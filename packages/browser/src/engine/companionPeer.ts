import { sha256 } from "@noble/hashes/sha2.js";
import {
  COMPANION_AUTH_INIT,
  COMPANION_AUTH_RESP,
  COMPANION_FRAME,
  COMPANION_HELLO_MORE_BATCH_ID,
  COMPANION_SYNC_CAPABILITY,
  COMPANION_SYNC_LIMITS,
  COMPANION_SYNC_VERSION,
  CompanionChannel,
  CompanionRoster,
  CompanionSyncEngine,
  CompanionSyncSession,
  DEVICES_CAPABILITY,
  GhostLink,
  RTC_CONFIG,
  bytesEqual,
  checkCompanionActionPolicy,
  createIdentity,
  deviceEchoFrame,
  deviceKeyZ32,
  deviceLinkPairing,
  fromBase64Url,
  fromZ32,
  isCompanionScope,
  isZ32Key,
  newDeviceSetSecret,
  randomBytes,
  readForwarded,
  sanitizeDisplayText,
  seedSigner,
  toBase64Url,
  utf8Decode,
  utf8Encode,
  type CompanionActionCheckInput,
  type CompanionDeltaInput,
  type CompanionDeltaRecord,
  type CompanionDeviceEntry,
  type CompanionEngineSnapshot,
  type CompanionPendingInitiator,
  type CompanionResult,
  type CompanionRole,
  type CompanionScope,
  type CompanionScopeSnapshot,
  type DeviceFrame,
  type JsonValue,
  type NativeEndpoint,
  type NativeTransport,
  type PairedTransport,
  type PkarrTransport,
  type PollIntervals,
  type Signer,
  type TransportDescriptors,
} from "@ghostly/core";
import { COMPANION_SYNC_META_KEY, COMPANION_SYNC_RANGE, COMPANION_SYNC_SCOPE_RANGE, STORES, companionSyncScopeKey, store, transact, wrap } from "../shared/idb";
import type {
  CompanionPairParams,
  CompanionPeerDeviceView,
  CompanionReadCursor,
  CompanionStatusView,
  CompanionSummaryView,
  CompanionSyncResultDevice,
  CompanionSyncResultView,
  EngineState,
  GroupView,
  LinkView,
  MessageReaction,
  PinView,
  Settings,
  StoredMessage,
  StoredPin,
} from "../shared/types";
import { openSecret, sealSecret, whenDataKeyDropped, type SealedSecret } from "./dataKey";
import type { StoragePort } from "./storagePort";

export const COMPANION_SYNC_STORE_KEY = "companionSync" as const;

/** Bounded below GhostLink's 60 KiB control frame ceiling once base64url-encoded inside `companion-frame`. */
const LINK_MAX_BATCH_BYTES = 32_768;
const LINK_MAX_BATCH_ITEMS = 64;
const DEFAULT_SYNC_TIMEOUT_S = 15;
const DEFAULT_SAVE_DEBOUNCE_MS = 250;
const PAIRING_URI_PREFIX = "ghostly-companion:v1:";
const MAX_READ_CURSOR_SKEW_MS = 60_000;
const MAX_TRACKED_REVISIONS = 32_768;
const MAX_TRACKED_REACTION_SHAPES = 32_768;

/** Sets `key` as the newest entry and drops the oldest past `cap`; returns the keys it dropped. */
function setBounded<K, V>(map: Map<K, V>, key: K, value: V, cap: number): K[] {
  const dropped: K[] = [];
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    dropped.push(oldest);
  }
  return dropped;
}

const ITEM_ID_SAFE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_SECRET_64 = /^[0-9a-fA-F]{64}$/;
const B64_KEY_43 = /^[A-Za-z0-9_-]{43}$/;
const WALLET_PREFIX = /^(?:wallet|wallets|payment|payments|cashu|lightning|breez|spark|ark|bark|fedimint|bdk|bitcoind|lnd|cln|nwc|usdt|mainnet)(?:$|:|\.|_|-)/i;

/**
 * Non-secret, non-wallet profile settings safe to converge over `companion-sync/1`.
 * Matches `packages/cli/src/companion.ts`; incoming `online` is accepted on the wire without flipping
 * this interactive device's local network switch.
 */
const OUTBOUND_SAFE_SETTING_KEYS = [
  "nick",
  "shareProfile",
  "publicProfiles",
  "sendTyping",
  "autoDownloads",
  "serveFiles",
] as const satisfies readonly (keyof Settings)[];

const INBOUND_SAFE_SETTING_KEYS = new Set<string>(OUTBOUND_SAFE_SETTING_KEYS);

interface PersistedPeerDevice {
  key: string;
  role: CompanionRole;
  name?: string;
}

interface PersistedCompanionRecord {
  version: typeof COMPANION_SYNC_VERSION;
  enabled: boolean;
  role: CompanionRole;
  deviceSeed: SealedSecret;
  deviceSetSecret: SealedSecret;
  devices: PersistedPeerDevice[];
  revoked: string[];
  rePairDeviceIds?: string[];
  revisions: Record<string, number>;
  readCursors?: Record<string, CompanionReadCursor>;
  inboundReadCursors?: Record<string, CompanionReadCursor>;
  snapshot: CompanionEngineSnapshot;
}

/**
 * Where the state is kept (`COMPANION_SYNC_META_KEY` and one `companionSyncScopeKey` row per scope, in the settings
 * store): `PersistedCompanionRecord` split so that a save writes this small row and the rows of the scopes that
 * changed, not every scope's log. Earlier versions kept the whole record under `COMPANION_SYNC_STORE_KEY`.
 */
interface PersistedCompanionMeta extends Omit<PersistedCompanionRecord, "snapshot" | "revisions"> {
  /** `snapshot` without its scopes (`exportSnapshotHead`): peer cursors, acked cursors, dropped scopes. */
  engine: CompanionEngineSnapshot;
  /** Every scope row saved with this row: a load that misses one refuses instead of starting with part of the state. */
  scopes: string[];
  /** Made anew by each save: a save that finds another one here (another writer) writes every row. */
  saveId: string;
}

interface PersistedCompanionScopeRow {
  scope: string;
  /** `snapshot.scopes[scope]`. */
  engine?: CompanionScopeSnapshot;
  /** This scope's `revisions`, as `[itemId, revision]`. */
  revisions?: [string, number][];
}

const revisionScopeOf = (key: string): string => key.slice(0, Math.max(0, key.indexOf("\0")));

/**
 * The record a per-scope save stands for, put back together (`snapshot.scopes` from the scope rows, `revisions` in key
 * order as a whole record kept them). Refuses when a scope the small row lists has no row, or a row is malformed.
 */
function joinScopeRows(
  rawMeta: unknown,
  keys: readonly IDBValidKey[],
  rows: readonly unknown[],
): { ok: true; record: Partial<PersistedCompanionRecord>; scopes: string[]; saveId: string | null; strayRows: boolean } | { ok: false; detail: string } {
  const bad = (what: string) => ({ ok: false as const, detail: `Corrupt companion store: ${what}` });
  if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) return bad("expected object record");
  const { engine, scopes, saveId, ...rest } = rawMeta as Partial<PersistedCompanionMeta>;
  if (!engine || typeof engine !== "object" || Array.isArray(engine)) return bad("invalid engine state");
  // Scope names are checked by `restoreSnapshot`, as a whole record's were (a wallet scope is refused as one).
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string") || new Set(scopes).size !== scopes.length) {
    return bad("invalid scope list");
  }
  const byKey = new Map<IDBValidKey, unknown>();
  keys.forEach((key, i) => byKey.set(key, rows[i]));
  const scopeEntries: [string, unknown][] = [];
  const revisionEntries: [string, unknown][] = [];
  for (const scope of scopes) {
    const row = byKey.get(companionSyncScopeKey(scope)) as PersistedCompanionScopeRow | undefined;
    if (!row) return bad("a saved scope is missing");
    if (typeof row !== "object" || Array.isArray(row) || row.scope !== scope) return bad("malformed scope row");
    if (row.engine !== undefined) scopeEntries.push([scope, row.engine]);
    if (row.revisions !== undefined) {
      if (!Array.isArray(row.revisions)) return bad("invalid revisions map");
      for (const pair of row.revisions) {
        if (!Array.isArray(pair) || typeof pair[0] !== "string") return bad("invalid revisions map");
        revisionEntries.push([`${scope}\0${pair[0]}`, pair[1]]);
      }
    }
  }
  revisionEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    ok: true,
    record: {
      ...rest,
      revisions: Object.fromEntries(revisionEntries) as Record<string, number>,
      snapshot: { ...engine, scopes: Object.fromEntries(scopeEntries) } as CompanionEngineSnapshot,
    },
    scopes,
    saveId: typeof saveId === "string" ? saveId : null,
    strayRows: keys.length !== scopes.length,
  };
}

interface PeerLinkState {
  deviceId: string;
  entry: CompanionDeviceEntry;
  link: GhostLink;
  endpoints: NativeEndpoint[];
  startingNative: Set<NativeTransport>;
  agreed: boolean;
  handshakeTranscript?: string;
  pending?: CompanionPendingInitiator;
  session?: CompanionSyncSession;
  syncEpoch: number;
  stopped: boolean;
}

export interface CompanionPeerHost {
  getState(): EngineState;
  getSettings(): Settings;
  online(): boolean;
  ownName(): string;
  transport(): PkarrTransport;
  pollIntervals(): PollIntervals | undefined;
  createPeerConnection(): (() => RTCPeerConnection) | undefined;
  nativeTransports(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>>;
  storage(): StoragePort;
  hasChat(linkId: string): boolean;
  contactShape?(linkId: string): string | undefined;
  hasGroup?(groupId: string): boolean;
  resolveGroupReadAt?(groupId: string, upToTimestamp: number, messageId?: string): number;
  groupReadMessageId?(groupId: string): string | undefined;
  isMessageDeleted(linkId: string, messageId: string): boolean;
  applyContactDelta(params: {
    linkId: string;
    peer: string | null;
    label: string | null;
    peerNick: string | null;
    verified: boolean;
  }): Promise<boolean>;
  chatPin?(linkId: string): StoredPin | undefined;
  applyChatPinDelta(params: { linkId: string; pin: StoredPin | undefined }): Promise<boolean>;
  groupPin?(groupId: string): StoredPin | undefined;
  applyGroupPinDelta?(params: { groupId: string; pin: StoredPin; hasExplicitN?: boolean }): Promise<boolean>;
  applySafeSettings(patch: Partial<Settings>): Promise<boolean>;
  noteSyncedMessage(linkId: string, message: StoredMessage, previous?: StoredMessage): Promise<void>;
  /**
   * A message my other device deleted (`chat.delete` / `group.delete`). `everyone`: deleted for everyone there (a removal,
   * mine or its author's), so its pin goes for good and the replies here that quote it lose its line; `false`: deleted
   * there only (Delete for me), so it goes from this device as such a delete does. An item without the flag (an app from
   * before it) is taken for everyone, as it was.
   */
  noteSyncedDelete(linkId: string, messageId: string, existed?: StoredMessage, everyone?: boolean): Promise<void>;
  noteSyncedReaction?(linkId: string, message: StoredMessage, by: string, emoji: string, at: number): Promise<void>;
  /** A reaction of mine numbered `n` came from my other device onto a row of `linkId`: my next one there goes past it. */
  noteSyncedMine?(linkId: string, n: number): Promise<void>;
  notifyMessagesChanged(linkId: string, ids: readonly string[]): Promise<void>;
  emitState(): void;
  now?: () => number;
  saveDebounceMs?: number;
}

const seedPlace = () => ({ store: STORES.settings, key: COMPANION_SYNC_STORE_KEY, field: "companion.deviceSeed" });
const secretPlace = () => ({ store: STORES.settings, key: COMPANION_SYNC_STORE_KEY, field: "companion.deviceSetSecret" });

export function safeCompanionItemId(raw: string): string {
  if (ITEM_ID_SAFE.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, "_");
  if (cleaned.length >= 1 && cleaned.length <= 80 && ITEM_ID_SAFE.test(cleaned)) {
    return `${cleaned}:${toBase64Url(sha256(utf8Encode(raw))).slice(0, 22)}`;
  }
  return `h:${toBase64Url(sha256(utf8Encode(raw)))}`;
}

export function decodeCompanionSecret32(raw: string, label = "deviceSetSecret"): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`companion-bad-secret: ${label} cannot be empty.`);
  if (trimmed === "<hidden>") {
    throw new Error(`companion-secret-hidden: Pass --show-secret to ghostly companion status/on to reveal ${label}.`);
  }
  if (HEX_SECRET_64.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (B64_KEY_43.test(trimmed)) {
    try {
      const bytes = fromBase64Url(trimmed);
      if (bytes.length === 32) return bytes;
    } catch { /* fall through */ }
  }
  throw new Error(`companion-bad-secret: ${label} must be 32 bytes encoded as 43-char base64url or 64-char hex.`);
}

function validZ32Key(value: string): boolean {
  return isZ32Key(value);
}

export function decodeCompanionPublicKey(raw: string, label = "peerKey"): Uint8Array {
  const trimmed = raw.trim();
  if (validZ32Key(trimmed)) return fromZ32(trimmed);
  if (B64_KEY_43.test(trimmed)) {
    try {
      const bytes = fromBase64Url(trimmed);
      if (bytes.length === 32) return bytes;
    } catch { /* fall through */ }
  }
  throw new Error(`companion-bad-key: ${label} must be a 52-char z-base-32 deviceId or 43-char base64url Ed25519 key.`);
}

/**
 * Parses sibling device specs matching `ghostly companion on --device`:
 * `<key>`, `<key>:<name>`, or `<role>:<key>[:<name>]` where `<role>` is `client` or `companion`.
 */
export function parseCompanionDeviceSpec(
  spec: string,
  defaultRole: CompanionRole = "companion",
): { key: Uint8Array; role: CompanionRole; name?: string } {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("companion-bad-key: Enter a companion device key or pairing code.");
  let rest = trimmed;
  let role: CompanionRole = defaultRole;
  if (rest.startsWith("client:") || rest.startsWith("companion:")) {
    const idx = rest.indexOf(":");
    role = rest.slice(0, idx) as CompanionRole;
    rest = rest.slice(idx + 1);
  }
  const colon = rest.indexOf(":");
  const keyPart = colon === -1 ? rest : rest.slice(0, colon);
  const namePart = colon === -1 ? undefined : rest.slice(colon + 1).trim();
  if (colon !== -1 && !namePart) throw new Error("companion-bad-name: Enter a non-empty device name after ':'.");
  if (namePart && namePart.length > 64) throw new Error("companion-bad-name: Device name must be 64 characters or fewer.");
  const key = decodeCompanionPublicKey(keyPart, "peerKey");
  return { key, role, ...(namePart ? { name: namePart } : {}) };
}

export function encodeCompanionPairingCode(params: {
  deviceSetSecret: string;
  deviceKey: string;
  role: CompanionRole;
  name?: string;
}): string {
  const base = `${PAIRING_URI_PREFIX}${params.deviceSetSecret}:${params.deviceKey}:${params.role}`;
  if (!params.name?.trim()) return base;
  return `${base}:${toBase64Url(utf8Encode(params.name.trim().slice(0, 64)))}`;
}

/** The name a paired device shows: the one typed, else the code's, without direction or invisible characters. */
function pairedName(typed: string | undefined, fromCode: string | undefined): { name?: string } {
  const name = sanitizeDisplayText(typed?.trim() || fromCode || "", 64);
  return name ? { name } : {};
}

/**
 * The secret carried inside a pairing code: one that does not decode means the code is damaged, not the separate
 * Shared secret field (which keeps `companion-bad-secret`). A `<hidden>` one still says how to reveal it.
 */
function decodeCodeSecret(raw: string): Uint8Array {
  try {
    return decodeCompanionSecret32(raw, "deviceSetSecret");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("companion-bad-secret: ")) {
      throw Object.assign(new Error("companion-bad-code: Invalid deviceSetSecret in pairing code."), { cause: error });
    }
    throw error;
  }
}

export function parseCompanionPairingCode(
  raw: string,
  defaultPeerRole: CompanionRole = "companion",
): { key: Uint8Array; role: CompanionRole; deviceSetSecret?: Uint8Array; name?: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("companion-bad-code: Pairing code cannot be empty.");

  if (trimmed.startsWith(PAIRING_URI_PREFIX)) {
    const parts = trimmed.slice(PAIRING_URI_PREFIX.length).split(":");
    if (parts.length < 3 || parts.length > 4) {
      throw new Error("companion-bad-code: Malformed ghostly-companion pairing code.");
    }
    const [secretRaw, keyRaw, roleRaw, nameB64] = parts;
    if (roleRaw !== "companion" && roleRaw !== "client") {
      throw new Error("companion-bad-code: Invalid role in pairing code.");
    }
    const secret = decodeCodeSecret(secretRaw!);
    const key = decodeCompanionPublicKey(keyRaw!, "deviceKey");
    let name: string | undefined;
    if (nameB64) {
      try {
        const decoded = utf8Decode(fromBase64Url(nameB64)).trim();
        if (decoded && decoded.length <= 64) name = decoded;
      } catch {
        throw new Error("companion-bad-code: Invalid device name in pairing code.");
      }
    }
    return { key, role: roleRaw, deviceSetSecret: secret, ...(name ? { name } : {}) };
  }

  if (trimmed.startsWith("{")) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error("companion-bad-code: Pairing JSON could not be parsed.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("companion-bad-code: Pairing JSON must be an object.");
    }
    const rawKey = typeof parsed.deviceKey === "string"
      ? parsed.deviceKey
      : typeof parsed.deviceId === "string"
        ? parsed.deviceId
        : "";
    if (!rawKey) throw new Error("companion-bad-code: Pairing JSON is missing deviceKey or deviceId.");
    const key = decodeCompanionPublicKey(rawKey, "deviceKey");
    const role: CompanionRole =
      parsed.role === "companion" || parsed.role === "client" ? parsed.role : defaultPeerRole;
    const secret =
      typeof parsed.deviceSetSecret === "string" && parsed.deviceSetSecret.trim()
        ? decodeCodeSecret(parsed.deviceSetSecret)
        : undefined;
    const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim().slice(0, 64) : undefined;
    return { key, role, ...(secret ? { deviceSetSecret: secret } : {}), ...(name ? { name } : {}) };
  }

  return parseCompanionDeviceSpec(trimmed, defaultPeerRole);
}

function companionRefusalError(code: string, detail?: string): Error {
  return new Error(`companion-${code}: ${detail ?? `Companion sync refused (${code})`}`);
}

/**
 * Interactive App/Browser `companion-sync/1` runtime (WISP 07).
 *
 * Pairs with a user-owned `ghostly companion` CLI daemon (or sibling peer), runs forward-secret XChaCha20-Poly1305
 * `CompanionChannel` + `CompanionSyncSession` sessions over derived `GhostLink` device links WITHOUT triggering
 * WISP 06 Active/Standby ~30s handoff blackouts, catches up missed 1:1 and group history/edits/deletes/reactions/pins/
 * read marks on reconnect, and strictly refuses all wallet keys, Cashu proofs, secrets, and Mainnet spends.
 */
export class CompanionPeerManager {
  private readonly now: () => number;
  private readonly saveDebounceMs: number;
  private initialized = false;
  /** True once the stored record was read (or found absent); `ensureInitialized` never makes an identity before. */
  private loadDone = false;
  private loading: Promise<void> | null = null;
  private enabled = false;
  private loadError: { code: string; message: string } | null = null;
  private role: CompanionRole = "client";
  private deviceSeedB64: string | null = null;
  private signer: Signer | null = null;
  private roster: CompanionRoster | null = null;
  private engine: CompanionSyncEngine | null = null;
  private peers: PersistedPeerDevice[] = [];
  private revokedIds = new Set<string>();
  private rePairDeviceIds = new Set<string>();
  private revisions = new Map<string, number>();
  private readCursors = new Map<string, CompanionReadCursor>();
  private inboundReadCursors = new Map<string, CompanionReadCursor>();
  private readonly effectiveGroupReads = new Map<string, number>();
  private readonly links = new Map<string, PeerLinkState>();
  private readonly peerResume = new Map<
    string,
    { resume?: PairedTransport; peerTransports?: PairedTransport[]; peerDescriptors?: TransportDescriptors }
  >();
  private readonly syncWaiters = new Set<() => void>();
  private readonly contactShapes = new Map<string, string>();
  private readonly groupShapes = new Map<string, string>();
  private readonly settingShapes = new Map<string, string>();
  private readonly chatPinShapes = new Map<string, string>();
  private readonly groupPinShapes = new Map<string, string>();
  private readonly reactionShapes = new Map<string, string>();
  private dirty = false;
  /** Scope rows the store holds (`companionSyncScopeKey`), as the last load or save left them. */
  private savedScopes = new Set<string>();
  /** Scopes whose row the next save writes or removes, besides those the engine reports changed. */
  private readonly unsavedScopes = new Set<string>();
  /**
   * The next save writes every row and removes all others (and the single record of earlier versions): the store
   * holds that record, nothing, or rows that are not this engine's.
   */
  private rewriteAll = true;
  /** The engine the saved rows are of: a new one (a new identity, a role change) is saved whole. */
  private savedEngine: CompanionSyncEngine | null = null;
  /** `saveId` of the small row this manager last read or wrote. */
  private savedId: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private inboundChain: Promise<void> = Promise.resolve();
  private pendingInboundBatches = 0;
  private closed = false;
  private unwatchDataKey: (() => void) | null = null;

  constructor(private readonly host: CompanionPeerHost) {
    this.now = host.now ?? Date.now;
    this.saveDebounceMs = Math.max(0, host.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS);
    this.unwatchDataKey = whenDataKeyDropped(() => {
      this.deviceSeedB64 = null;
      void this.closeAllPeerLinks();
    });
  }

  private hostHasGroup(groupId: string): boolean {
    if (this.host.hasGroup) return this.host.hasGroup(groupId);
    return this.host.getState().groups.some((g) => g.id === groupId);
  }

  private failLoad(code: string, message: string): void {
    this.loadError = { code, message };
    this.enabled = false;
    this.initialized = false;
    this.signer = null;
    this.roster = null;
    this.engine = null;
    this.deviceSeedB64 = null;
    this.peers = [];
  }

  private throwIfLoadFailed(): void {
    if (!this.loadError) return;
    throw companionRefusalError(this.loadError.code, this.loadError.message);
  }

  async start(): Promise<void> {
    await this.load();
    if (this.enabled && this.initialized && !this.loadError && this.host.online()) {
      this.reconcilePeerLinks();
    }
  }

  /**
   * Reads the stored `companionSync` record once, without dialling (a limited engine reads it too, so its status shows
   * the stored pairing). Concurrent callers share the one read; later calls never read over the live state. A read
   * that fails throws and is tried again on the next call: it never counts as "nothing stored", since a fresh identity
   * saved after it would replace the stored pairing.
   */
  load(): Promise<void> {
    if (this.loadDone) return Promise.resolve();
    return (this.loading ??= this.loadFromStore().then(
      () => {
        this.loadDone = true;
        this.loading = null;
      },
      (error: unknown) => {
        this.loading = null;
        throw error;
      },
    ));
  }

  private async loadFromStore(): Promise<void> {
    let legacy: unknown;
    let meta: unknown;
    let rowKeys: IDBValidKey[];
    let rows: unknown[];
    try {
      // One read transaction: the small row and the scope rows as one save left them.
      const s = await store(STORES.settings, "readonly");
      [legacy, meta, rowKeys, rows] = await Promise.all([
        wrap<unknown>(s.get(COMPANION_SYNC_STORE_KEY)),
        wrap<unknown>(s.get(COMPANION_SYNC_META_KEY)),
        wrap(s.getAllKeys(COMPANION_SYNC_SCOPE_RANGE())),
        wrap<unknown[]>(s.getAll(COMPANION_SYNC_SCOPE_RANGE())),
      ]);
    } catch {
      throw companionRefusalError(
        "storeUnavailable",
        "Could not read the saved companion sync settings; nothing was changed. Try again.",
      );
    }
    // The single record of an earlier version wins over rows beside it: a save of this version removes it in the
    // transaction that writes the rows, so rows next to it are older (that version saved after them). The next save
    // converts it, in one transaction.
    let rawStored: unknown = legacy;
    let split: Extract<ReturnType<typeof joinScopeRows>, { ok: true }> | null = null;
    if ((legacy === undefined || legacy === null) && meta !== undefined && meta !== null) {
      const joined = joinScopeRows(meta, rowKeys, rows);
      if (!joined.ok) {
        this.failLoad("corrupt", joined.detail);
        return;
      }
      split = joined;
      rawStored = joined.record;
    }
    if (rawStored === undefined || rawStored === null) return;
    if (typeof rawStored !== "object" || Array.isArray(rawStored)) {
      this.failLoad("corrupt", "Corrupt companion store: expected object record");
      return;
    }
    const stored = rawStored as Partial<PersistedCompanionRecord>;
    if (stored.version !== COMPANION_SYNC_VERSION) {
      this.failLoad("unsupportedVersion", "Unsupported companion store version");
      return;
    }
    if (stored.role !== "client" && stored.role !== "companion") {
      this.failLoad("corrupt", "Corrupt companion store: invalid role");
      return;
    }
    if (!stored.deviceSeed || !stored.deviceSetSecret) {
      this.failLoad("corrupt", "Corrupt companion store: missing sealed credentials");
      return;
    }

    let seedRaw: string;
    let secretRaw: string;
    try {
      seedRaw = await openSecret(stored.deviceSeed, seedPlace());
      secretRaw = await openSecret(stored.deviceSetSecret, secretPlace());
    } catch {
      this.failLoad("corrupt", "Corrupt companion store: unable to open sealed credentials");
      return;
    }

    let seed: Uint8Array;
    let secret: Uint8Array;
    try {
      seed = decodeCompanionSecret32(seedRaw, "companion.deviceSeed");
      secret = decodeCompanionSecret32(secretRaw, "companion.deviceSetSecret");
    } catch {
      this.failLoad("corrupt", "Corrupt companion store: invalid device credential length");
      return;
    }

    const signer = seedSigner(Uint8Array.from(seed));
    const seedB64 = toBase64Url(seed);
    seed.fill(0);
    const ownId = deviceKeyZ32(signer.publicKey);

    if (stored.devices !== undefined && !Array.isArray(stored.devices)) {
      secret.fill(0);
      this.failLoad("corrupt", "Corrupt companion store: invalid devices array");
      return;
    }
    const peers: PersistedPeerDevice[] = [];
    for (const raw of stored.devices ?? []) {
      if (
        !raw ||
        typeof raw !== "object" ||
        (raw.role !== "client" && raw.role !== "companion") ||
        typeof raw.key !== "string" ||
        !B64_KEY_43.test(raw.key)
      ) {
        secret.fill(0);
        this.failLoad("corrupt", "Corrupt companion store: malformed device entry");
        return;
      }
      try {
        const pub = fromBase64Url(raw.key);
        if (pub.length !== 32) {
          secret.fill(0);
          this.failLoad("corrupt", "Corrupt companion store: invalid device key length");
          return;
        }
        if (deviceKeyZ32(pub) === ownId) continue;
        peers.push({
          key: raw.key,
          role: raw.role,
          ...(typeof raw.name === "string" && raw.name ? { name: raw.name } : {}),
        });
      } catch {
        secret.fill(0);
        this.failLoad("corrupt", "Corrupt companion store: undecodable device key");
        return;
      }
    }

    const rosterEntries: CompanionDeviceEntry[] = [
      { key: signer.publicKey, role: stored.role },
      ...peers.slice(0, COMPANION_SYNC_LIMITS.maxDevices - 1).map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];
    const roster = new CompanionRoster(secret, rosterEntries);
    secret.fill(0);

    if (stored.revoked !== undefined && !Array.isArray(stored.revoked)) {
      this.failLoad("corrupt", "Corrupt companion store: invalid revoked list");
      return;
    }
    const revoked = new Set<string>();
    for (const id of stored.revoked ?? []) {
      if (typeof id !== "string" || !validZ32Key(id)) {
        this.failLoad("corrupt", "Corrupt companion store: invalid revoked device id");
        return;
      }
      if (id !== ownId) {
        revoked.add(id);
        roster.revokeDevice(id);
      }
    }

    const engine = new CompanionSyncEngine({
      deviceKey: signer.publicKey,
      role: stored.role,
      roster,
      defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
      defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    if (stored.snapshot !== undefined) {
      const restored = engine.restoreSnapshot(stored.snapshot);
      if (!restored.ok) {
        // Keep the profile usable while refusing unsafe or tampered companion state.
        this.failLoad(
          restored.error,
          restored.detail ?? `Stored companion snapshot failed safety check (${restored.error})`,
        );
        return;
      }
    }

    this.revisions.clear();
    if (stored.revisions !== undefined) {
      if (!stored.revisions || typeof stored.revisions !== "object" || Array.isArray(stored.revisions)) {
        this.failLoad("corrupt", "Corrupt companion store: invalid revisions map");
        return;
      }
      for (const [k, v] of Object.entries(stored.revisions)) {
        if (Number.isSafeInteger(v) && v >= 1) setBounded(this.revisions, k, v, MAX_TRACKED_REVISIONS);
      }
    }

    const maxAllowedTs = this.now() + MAX_READ_CURSOR_SKEW_MS;
    this.readCursors.clear();
    if (stored.readCursors && typeof stored.readCursors === "object" && !Array.isArray(stored.readCursors)) {
      for (const [scope, cur] of Object.entries(stored.readCursors)) {
        if (!isCompanionScope(scope) || engine.isScopeDropped(scope) || !cur || typeof cur !== "object") continue;
        if (Number.isSafeInteger(cur.upToTimestamp) && cur.upToTimestamp >= 0) {
          this.readCursors.set(scope, {
            upToTimestamp: Math.min(cur.upToTimestamp, maxAllowedTs),
            ...(typeof cur.messageId === "string" && cur.messageId ? { messageId: cur.messageId } : {}),
          });
        }
      }
    }

    this.inboundReadCursors.clear();
    if (stored.inboundReadCursors && typeof stored.inboundReadCursors === "object" && !Array.isArray(stored.inboundReadCursors)) {
      for (const [scope, cur] of Object.entries(stored.inboundReadCursors)) {
        if (!isCompanionScope(scope) || engine.isScopeDropped(scope) || !cur || typeof cur !== "object") continue;
        if (Number.isSafeInteger(cur.upToTimestamp) && cur.upToTimestamp >= 0) {
          this.inboundReadCursors.set(scope, {
            upToTimestamp: Math.min(cur.upToTimestamp, maxAllowedTs),
            ...(typeof cur.messageId === "string" && cur.messageId ? { messageId: cur.messageId } : {}),
          });
        }
      }
    }

    this.contactShapes.clear();
    for (const item of engine.getScopeSnapshot("contacts")) {
      if (item.authorDevice === ownId && typeof item.payload.chat === "string") {
        const peer = typeof item.payload.peer === "string" ? item.payload.peer : "";
        const label = typeof item.payload.label === "string" ? item.payload.label : "";
        const peerName = typeof item.payload.peerName === "string" ? item.payload.peerName : "";
        const verified = item.payload.verified ? 1 : 0;
        this.contactShapes.set(item.payload.chat, `${peer}|${label}|${peerName}|${verified}`);
      }
    }

    this.groupShapes.clear();
    for (const [scope, items] of Object.entries(engine.getAllSnapshots())) {
      if (!scope.startsWith("group:")) continue;
      const meta = items.find((it) => it.itemId === "meta" && it.authorDevice === ownId);
      if (meta) {
        const name = typeof meta.payload.name === "string" ? meta.payload.name : "";
        const status = typeof meta.payload.status === "string" ? meta.payload.status : "";
        const memberCount = typeof meta.payload.memberCount === "number" ? meta.payload.memberCount : 0;
        this.groupShapes.set(scope.slice(6), `${name}|${status}|${memberCount}`);
      }
    }

    this.deviceSeedB64 = seedB64;
    this.signer = signer;
    this.role = stored.role;
    this.peers = peers
      .filter((p) => !revoked.has(deviceKeyZ32(fromBase64Url(p.key))))
      .slice(0, COMPANION_SYNC_LIMITS.maxDevices - 1);
    const activePeerIds = new Set(this.peers.map((p) => deviceKeyZ32(fromBase64Url(p.key))));
    this.rePairDeviceIds.clear();
    if (Array.isArray(stored.rePairDeviceIds)) {
      for (const id of stored.rePairDeviceIds) {
        if (typeof id === "string" && activePeerIds.has(id)) this.rePairDeviceIds.add(id);
      }
    }
    this.revokedIds = revoked;
    this.roster = roster;
    this.engine = engine;
    this.enabled = stored.enabled === true;
    this.initialized = true;
    this.loadError = null;
    // What the store holds now: the rows just read are this engine's; a single record or stray rows are rewritten whole.
    engine.takeChangedScopes();
    this.unsavedScopes.clear();
    this.savedEngine = engine;
    this.savedScopes = new Set(split?.scopes ?? []);
    this.savedId = split?.saveId ?? null;
    this.rewriteAll = !split || split.strayRows;
    this.seedDroppedShapesFromState(this.host.getState());
  }

  /**
   * Records current shapes for pre-existing links and groups whose companion scopes are already dropped or tombstoned,
   * so app restarts or sync/stop passes do not treat remotely purged scopes as newly re-added locally.
   */
  private seedDroppedShapesFromState(state: EngineState): void {
    if (!this.engine) return;
    for (const link of state.links) {
      if (this.contactShapes.has(link.id)) continue;
      const chatScope = `chat:${link.id}`;
      const itemId = safeCompanionItemId(`contact:${link.id}`);
      if (
        (isCompanionScope(chatScope) && this.engine.isScopeDropped(chatScope)) ||
        this.engine.hasTombstone("contacts", itemId)
      ) {
        this.contactShapes.set(link.id, this.contactShapeOf(link));
      }
    }
    for (const group of state.groups) {
      if (this.groupShapes.has(group.id)) continue;
      const groupScope = `group:${group.id}`;
      const groupRefId = safeCompanionItemId(`group:${group.id}`);
      if (
        (isCompanionScope(groupScope) && this.engine.isScopeDropped(groupScope)) ||
        this.engine.hasTombstone("contacts", groupRefId)
      ) {
        this.groupShapes.set(group.id, this.groupShapeOf(group));
      }
    }
  }

  private ensureInitialized(role?: CompanionRole, initialSecret?: Uint8Array): void {
    this.throwIfLoadFailed();
    if (this.initialized && this.signer && this.roster && this.engine && this.deviceSeedB64) return;
    // A fresh identity only when the store was read and holds none: before that, it would be saved over the stored one.
    if (!this.loadDone) {
      throw companionRefusalError("notLoaded", "The saved companion sync settings were not read yet; nothing was changed.");
    }
    const seed = randomBytes(32);
    this.deviceSeedB64 = toBase64Url(seed);
    this.signer = seedSigner(Uint8Array.from(seed));
    seed.fill(0);
    this.role = role ?? "client";
    const secret = initialSecret ? Uint8Array.from(initialSecret) : newDeviceSetSecret();
    this.roster = new CompanionRoster(secret, [{ key: this.signer.publicKey, role: this.role }]);
    secret.fill(0);
    this.engine = new CompanionSyncEngine({
      deviceKey: this.signer.publicKey,
      role: this.role,
      roster: this.roster,
      defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
      defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    this.initialized = true;
  }

  private scheduleSave(): void {
    if (this.loadError || !this.initialized || !this.roster || !this.engine || !this.deviceSeedB64) return;
    this.dirty = true;
    if (this.closed || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, this.saveDebounceMs);
    (this.saveTimer as { unref?: () => void }).unref?.();
  }

  async flushSave(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const run = async () => {
      while (this.dirty) {
        this.dirty = false;
        if (this.loadError || !this.initialized || !this.roster || !this.engine || !this.deviceSeedB64) return;
        const secretBytes = this.roster.deviceSetSecret;
        const secretB64 = toBase64Url(secretBytes);
        secretBytes.fill(0);
        const [sealedSeed, sealedSecret] = await Promise.all([
          sealSecret(this.deviceSeedB64, seedPlace()),
          sealSecret(secretB64, secretPlace()),
        ]);
        const readCursors: Record<string, CompanionReadCursor> = {};
        for (const [k, v] of [...this.readCursors.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          readCursors[k] = { ...v };
        }
        const inboundReadCursors: Record<string, CompanionReadCursor> = {};
        for (const [k, v] of [...this.inboundReadCursors.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          inboundReadCursors[k] = { ...v };
        }
        const meta: Omit<PersistedCompanionMeta, "engine" | "scopes" | "saveId"> = {
          version: COMPANION_SYNC_VERSION,
          enabled: this.enabled,
          role: this.role,
          deviceSeed: sealedSeed,
          deviceSetSecret: sealedSecret,
          devices: this.peers.map((p) => ({ key: p.key, role: p.role, ...(p.name ? { name: p.name } : {}) })),
          revoked: [...this.revokedIds].sort(),
          ...(this.rePairDeviceIds.size ? { rePairDeviceIds: [...this.rePairDeviceIds].sort() } : {}),
          ...(Object.keys(readCursors).length ? { readCursors } : {}),
          ...(Object.keys(inboundReadCursors).length ? { inboundReadCursors } : {}),
        };
        await this.writeRows(this.engine, meta);
      }
    };
    this.saveChain = this.saveChain.then(run, run).catch(() => {});
    await this.saveChain;
  }

  /**
   * One transaction: the small row, the rows of the scopes changed since the last save (a scope with nothing left loses
   * its row) and the single record of earlier versions removed. Every row is written, and every other one removed,
   * when `rewriteAll` is set, the engine is another one, or the small row was saved by another writer since. Rows are
   * built when the transaction reads that row, so nothing changes between the check and the write. A write that
   * fails leaves its scopes to the next save.
   */
  private async writeRows(engine: CompanionSyncEngine, meta: Omit<PersistedCompanionMeta, "engine" | "scopes" | "saveId">): Promise<void> {
    let taken: string[] = [];
    let whole = false;
    let nextSaved = this.savedScopes;
    const saveId = toBase64Url(randomBytes(12));
    try {
      await transact([STORES.settings], (stores) => {
        const s = stores[STORES.settings]!;
        const current = s.get(COMPANION_SYNC_META_KEY);
        current.onsuccess = () => {
          for (const scope of engine.takeChangedScopes()) this.unsavedScopes.add(scope);
          const storedId = (current.result as { saveId?: unknown } | undefined)?.saveId;
          whole = this.rewriteAll || engine !== this.savedEngine || storedId !== this.savedId;
          taken = [...this.unsavedScopes];
          this.unsavedScopes.clear();
          const revisionsOf = new Map<string, [string, number][]>();
          const wanted = whole ? null : new Set(taken);
          for (const [key, value] of this.revisions) {
            const scope = revisionScopeOf(key);
            if (wanted && !wanted.has(scope)) continue;
            let list = revisionsOf.get(scope);
            if (!list) revisionsOf.set(scope, (list = []));
            list.push([key.slice(scope.length + 1), value]);
          }
          const names = whole ? new Set<string>([...engine.listScopes(), ...revisionsOf.keys()]) : wanted!;
          nextSaved = whole ? new Set<string>() : new Set(this.savedScopes);
          if (whole) s.delete(COMPANION_SYNC_RANGE());
          s.delete(COMPANION_SYNC_STORE_KEY);
          for (const scope of [...names].sort()) {
            const part = isCompanionScope(scope) ? engine.exportScope(scope) : undefined;
            const revisions = isCompanionScope(scope)
              ? revisionsOf.get(scope)?.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
              : undefined;
            if (!part && !revisions?.length) {
              if (!whole && nextSaved.delete(scope)) s.delete(companionSyncScopeKey(scope));
              continue;
            }
            const row: PersistedCompanionScopeRow = { scope, ...(part ? { engine: part } : {}), ...(revisions?.length ? { revisions } : {}) };
            s.put(row, companionSyncScopeKey(scope));
            nextSaved.add(scope);
          }
          const saved: PersistedCompanionMeta = { ...meta, engine: engine.exportSnapshotHead(), scopes: [...nextSaved].sort(), saveId };
          s.put(saved, COMPANION_SYNC_META_KEY);
        };
      });
    } catch (error) {
      for (const scope of taken) this.unsavedScopes.add(scope);
      if (whole) this.rewriteAll = true;
      throw error;
    }
    this.savedScopes = nextSaved;
    this.savedEngine = engine;
    this.savedId = saveId;
    this.rewriteAll = false;
  }

  summary(): CompanionSummaryView | undefined {
    if (!this.initialized || (!this.enabled && this.peers.length === 0)) return undefined;
    let connectedPeers = 0;
    let pendingDeltas = 0;
    for (const peer of this.peers) {
      const deviceId = deviceKeyZ32(fromBase64Url(peer.key));
      const st = this.links.get(deviceId);
      if (st?.session && !st.session.channel.isClosed) connectedPeers++;
      if (this.engine) pendingDeltas += this.engine.getPendingCountForPeer(deviceId);
    }
    let readCursors: Record<string, CompanionReadCursor> | undefined;
    if (this.inboundReadCursors.size > 0) {
      readCursors = {};
      for (const [scope, cur] of [...this.inboundReadCursors.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const eff = this.effectiveGroupReads.get(scope) ?? 0;
        readCursors[scope] = {
          ...cur,
          upToTimestamp: Math.max(cur.upToTimestamp, eff),
        };
      }
    }
    return {
      enabled: this.enabled,
      connectedPeers,
      totalPeers: this.peers.length,
      pendingDeltas,
      ...(readCursors && { readCursors }),
    };
  }

  // Counted in place: Devices asks for the status every 5 s, and a copy of the whole store took ~27 ms at 50,000 rows.
  private bufferedDeltaCount(): number {
    return this.engine ? this.engine.getBufferedLogCount() : 0;
  }

  private scopeCounts(): Record<string, number> {
    return this.engine ? this.engine.getLiveItemCounts() : {};
  }

  private serializeReadCursors(): Record<string, CompanionReadCursor> {
    const out: Record<string, CompanionReadCursor> = {};
    for (const [scope, cur] of [...this.readCursors.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      out[scope] = { ...cur };
    }
    return out;
  }

  private peerViews(): CompanionPeerDeviceView[] {
    if (!this.engine) return [];
    return this.peers.map((peer) => {
      const peerPub = fromBase64Url(peer.key);
      const deviceId = deviceKeyZ32(peerPub);
      const st = this.links.get(deviceId);
      const connected = Boolean(st?.session && !st.session.channel.isClosed);
      return {
        deviceId,
        key: peer.key,
        role: peer.role,
        name: (peer.name && sanitizeDisplayText(peer.name, 64)) || null,
        connected,
        ...(this.rePairDeviceIds.has(deviceId) ? { needsRePair: true as const } : {}),
        peerCursors: this.engine!.getPeerCursors(deviceId),
        ackedCursors: this.engine!.getAckedCursors(deviceId),
        pendingDeltas: this.engine!.getPendingCountForPeer(deviceId),
      };
    });
  }

  status(options: { showSecret?: boolean } = {}): CompanionStatusView {
    if (this.loadError || !this.initialized || !this.signer || !this.roster || !this.engine) {
      return {
        enabled: false,
        running: false,
        ...(this.loadError ? { error: this.loadError.code, errorDetail: this.loadError.message } : {}),
        role: this.role,
        deviceId: null,
        deviceKey: null,
        deviceSetSecret: null,
        pairingCode: null,
        cliEnrollCommand: null,
        scopes: {},
        scopeCounts: {},
        bufferedDeltas: 0,
        readCursors: {},
        companions: [],
        devices: [],
      };
    }
    const ownKeyB64 = toBase64Url(this.signer.publicKey);
    const ownName =
      this.host
        .ownName()
        .replace(/[^\p{L}\p{N} ._-]/gu, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 32) || "App";
    const secretBytes = this.roster.deviceSetSecret;
    const secretB64 = toBase64Url(secretBytes);
    secretBytes.fill(0);
    const show = options.showSecret === true;
    const peerViews = this.peerViews();
    const rePairNeeded = peerViews
      .filter((p) => p.needsRePair)
      .map((p) => p.name || p.deviceId.slice(0, 12));

    return {
      enabled: this.enabled,
      running: this.enabled && this.host.online(),
      role: this.role,
      deviceId: deviceKeyZ32(this.signer.publicKey),
      deviceKey: ownKeyB64,
      deviceSetSecret: show ? secretB64 : "<hidden>",
      pairingCode: show
        ? encodeCompanionPairingCode({
            deviceSetSecret: secretB64,
            deviceKey: ownKeyB64,
            role: this.role,
            name: ownName,
          })
        : null,
      cliEnrollCommand: `ghostly companion on --device '${this.role}:${ownKeyB64}:${ownName}'`,
      scopes: this.engine.getLocalHeadCursors(),
      scopeCounts: this.scopeCounts(),
      bufferedDeltas: this.bufferedDeltaCount(),
      readCursors: this.serializeReadCursors(),
      ...(rePairNeeded.length > 0 ? { rePairNeeded } : {}),
      companions: peerViews,
      devices: peerViews,
    };
  }

  /** Enforces WISP 07 policy and appends a validated local delta directly. */
  recordDelta(
    input: CompanionDeltaInput,
    action: CompanionActionCheckInput = { kind: "sync.catchup" },
  ): CompanionResult<CompanionDeltaRecord> {
    const policy = checkCompanionActionPolicy(action);
    if (!policy.ok) return policy;
    if (this.loadError) {
      return { ok: false, error: "invalidPayload", detail: this.loadError.message };
    }
    if (!this.loadDone) {
      return { ok: false, error: "invalidPayload", detail: "The saved companion sync settings were not read yet" };
    }
    this.ensureInitialized();
    const res = this.engine!.appendDelta(input);
    if (!res.ok) return res;
    const revKey = `${input.scope}\0${input.itemId}`;
    const prev = this.revisions.get(revKey) ?? 0;
    if (input.revision > prev) this.setRevision(revKey, input.revision);
    this.scheduleSave();
    this.pushToConnectedPeers([input.scope]);
    return res;
  }

  /** `revisions[key] = value` (the newest kept, at most `MAX_TRACKED_REVISIONS`), noting the scope rows that change. */
  private setRevision(key: string, value: number): void {
    const dropped = setBounded(this.revisions, key, value, MAX_TRACKED_REVISIONS);
    this.unsavedScopes.add(revisionScopeOf(key));
    for (const old of dropped) this.unsavedScopes.add(revisionScopeOf(old));
  }

  private nextRevision(scope: CompanionScope, itemId: string, minRevision = 1): number {
    const key = `${scope}\0${itemId}`;
    const current = this.engine?.getItemRevision(scope, itemId) ?? 0;
    const prev = Math.max(this.revisions.get(key) ?? 0, current);
    const next = Math.max(prev + 1, minRevision);
    this.setRevision(key, next);
    return next;
  }

  async pair(params: CompanionPairParams = {}): Promise<CompanionStatusView> {
    await this.load();
    const nextLocalRole: CompanionRole = params.role ?? (this.initialized ? this.role : "client");
    if (nextLocalRole !== "client" && nextLocalRole !== "companion") {
      throw new Error("companion-bad-role: Role must be client or companion.");
    }
    const defaultPeerRole: CompanionRole = params.peerRole ?? (nextLocalRole === "client" ? "companion" : "client");

    let parsedPeer: { key: Uint8Array; role: CompanionRole; name?: string } | undefined;
    let codeSecret: Uint8Array | undefined;

    if (params.pairingCode !== undefined && params.pairingCode.trim()) {
      const fromCode = parseCompanionPairingCode(params.pairingCode, defaultPeerRole);
      parsedPeer = {
        key: fromCode.key,
        role: params.peerRole ?? fromCode.role,
        ...pairedName(params.name, fromCode.name),
      };
      codeSecret = fromCode.deviceSetSecret;
    } else if (params.peerKey !== undefined && params.peerKey.trim()) {
      const spec = parseCompanionDeviceSpec(params.peerKey, defaultPeerRole);
      parsedPeer = {
        key: spec.key,
        role: params.peerRole ?? spec.role,
        ...pairedName(params.name, spec.name),
      };
    }

    const explicitSecret =
      params.deviceSetSecret !== undefined && params.deviceSetSecret.trim()
        ? decodeCompanionSecret32(params.deviceSetSecret, "deviceSetSecret")
        : codeSecret;

    this.ensureInitialized(nextLocalRole, explicitSecret);
    const signer = this.signer!;
    const roster = this.roster!;

    const peerById = new Map<string, PersistedPeerDevice>();
    for (const p of this.peers) peerById.set(deviceKeyZ32(fromBase64Url(p.key)), { ...p });
    const pairedPeerId = parsedPeer ? deviceKeyZ32(parsedPeer.key) : null;

    if (parsedPeer && pairedPeerId) {
      if (bytesEqual(parsedPeer.key, signer.publicKey)) {
        explicitSecret?.fill(0);
        throw new Error("companion-self-key: Cannot pair this device with its own companion key.");
      }
      // A device revoked here comes back only when the caller says so: an old code of a lost device is not enough.
      if (this.revokedIds.has(pairedPeerId) && params.readmitRevoked !== true) {
        explicitSecret?.fill(0);
        throw new Error("companion-revoked-device: This device was revoked here. Pair it again only if it is yours.");
      }
      peerById.set(pairedPeerId, {
        key: toBase64Url(parsedPeer.key),
        role: parsedPeer.role,
        ...(parsedPeer.name ? { name: parsedPeer.name } : {}),
      });
    }

    if (peerById.size + 1 > COMPANION_SYNC_LIMITS.maxDevices) {
      explicitSecret?.fill(0);
      throw new Error(
        `companion-roster-full: A companion roster holds at most ${COMPANION_SYNC_LIMITS.maxDevices} devices.`,
      );
    }

    const updatedPeers = [...peerById.values()];
    const activeEntries: CompanionDeviceEntry[] = [
      { key: signer.publicKey, role: nextLocalRole },
      ...updatedPeers.map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];

    const currentSecret = roster.deviceSetSecret;
    const secretChanged = explicitSecret !== undefined && !bytesEqual(explicitSecret, currentSecret);
    // A code's secret replaces this device set's: every other companion drops out until re-paired. Only when asked to.
    if (secretChanged && params.replaceSecret !== true && updatedPeers.some((p) => deviceKeyZ32(fromBase64Url(p.key)) !== pairedPeerId)) {
      explicitSecret.fill(0);
      currentSecret.fill(0);
      throw new Error("companion-replaces-secret: This code replaces the shared secret. Your other companions would need to pair again.");
    }
    if (pairedPeerId) this.revokedIds.delete(pairedPeerId);
    const secretToUse = explicitSecret ? Uint8Array.from(explicitSecret) : currentSecret;
    if (explicitSecret) {
      explicitSecret.fill(0);
      currentSecret.fill(0);
    }
    const roleChanged = nextLocalRole !== this.role;

    let replacementEngine: CompanionSyncEngine | undefined;
    if (roleChanged) {
      const snap = this.engine!.exportSnapshot();
      const candidateRoster = new CompanionRoster(Uint8Array.from(secretToUse), activeEntries);
      for (const revId of this.revokedIds) candidateRoster.revokeDevice(revId);
      const nextEngine = new CompanionSyncEngine({
        deviceKey: signer.publicKey,
        role: nextLocalRole,
        roster: candidateRoster,
        defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
        defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
      });
      const restored = nextEngine.restoreSnapshot(snap);
      if (!restored.ok) {
        secretToUse.fill(0);
        throw companionRefusalError(
          restored.error,
          restored.detail ?? `Failed to restore companion snapshot on role change (${restored.error})`,
        );
      }
      replacementEngine = nextEngine;
    }

    this.role = nextLocalRole;
    this.peers = updatedPeers;
    roster.rotateDeviceSet(secretToUse, activeEntries);
    secretToUse.fill(0);
    for (const revId of this.revokedIds) roster.revokeDevice(revId);

    if (pairedPeerId) this.rePairDeviceIds.delete(pairedPeerId);
    if (secretChanged) {
      for (const p of updatedPeers) {
        const id = deviceKeyZ32(fromBase64Url(p.key));
        if (id !== pairedPeerId) this.rePairDeviceIds.add(id);
      }
    }

    if (replacementEngine) {
      replacementEngine = new CompanionSyncEngine({
        deviceKey: signer.publicKey,
        role: nextLocalRole,
        roster,
        defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
        defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
      });
      const restored = replacementEngine.restoreSnapshot(this.engine!.exportSnapshot());
      if (!restored.ok) {
        throw companionRefusalError(restored.error, restored.detail);
      }
      this.engine = replacementEngine;
    }

    if (secretChanged || roleChanged) {
      if (secretChanged) this.peerResume.clear();
      await this.closeAllPeerLinks();
    }

    this.enabled = true;
    await this.seedFromHostState();
    this.scheduleSave();
    await this.flushSave();

    if (this.host.online()) this.reconcilePeerLinks();
    this.host.emitState();
    return this.status({ showSecret: params.showSecret });
  }

  async revoke(params: { device: string; rotateSecret?: boolean }): Promise<CompanionStatusView> {
    await this.load();
    this.throwIfLoadFailed();
    if (!this.initialized || !this.signer || !this.roster || !this.engine) {
      throw new Error("companion-not-initialized: Companion sync is not configured on this profile.");
    }
    const ownId = deviceKeyZ32(this.signer.publicKey);
    const peerById = new Map<string, PersistedPeerDevice>();
    for (const p of this.peers) peerById.set(deviceKeyZ32(fromBase64Url(p.key)), { ...p });

    const targetId = this.resolvePeerTarget(params.device, peerById);
    if (targetId === ownId) {
      throw new Error("companion-self-revoke: Cannot revoke this device's own companion key.");
    }

    const shouldRotate = params.rotateSecret ?? true;
    peerById.delete(targetId);
    this.revokedIds.add(targetId);
    this.rePairDeviceIds.delete(targetId);
    this.peers = [...peerById.values()];

    const activeEntries: CompanionDeviceEntry[] = [
      { key: this.signer.publicKey, role: this.role },
      ...this.peers.map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];

    const secretToUse = shouldRotate ? newDeviceSetSecret() : this.roster.deviceSetSecret;
    this.roster.rotateDeviceSet(secretToUse, activeEntries);
    secretToUse.fill(0);
    for (const revId of this.revokedIds) this.roster.revokeDevice(revId);

    this.peerResume.delete(targetId);
    await this.closePeerLink(targetId);
    if (shouldRotate) {
      for (const p of this.peers) {
        this.rePairDeviceIds.add(deviceKeyZ32(fromBase64Url(p.key)));
      }
      this.peerResume.clear();
      await this.closeAllPeerLinks();
      if (this.enabled && this.host.online()) this.reconcilePeerLinks();
    }

    this.scheduleSave();
    await this.flushSave();
    this.host.emitState();
    return this.status();
  }

  /**
   * After a device is removed from the device set (Remove, or Lost or stolen): that device's copy of the profile holds
   * this companion key and shared secret, which move with the profile. Both are made again, so the copy no longer
   * passes for this device, and every companion is asked to pair again: until then it still accepts the old pair,
   * since nothing on the wire tells it. Nothing when companion sync was never set up here.
   */
  async rotateIdentity(): Promise<void> {
    await this.load();
    this.throwIfLoadFailed();
    if (!this.initialized || !this.signer || !this.roster || !this.engine) return;
    const seed = randomBytes(32);
    const signer = seedSigner(Uint8Array.from(seed));
    const seedB64 = toBase64Url(seed);
    seed.fill(0);
    const nextEngine = new CompanionSyncEngine({
      deviceKey: signer.publicKey,
      role: this.role,
      roster: this.roster,
      defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
      defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    const restored = nextEngine.restoreSnapshot(this.engine.exportSnapshot());
    if (!restored.ok) throw companionRefusalError(restored.error, restored.detail);

    this.peerResume.clear();
    await this.closeAllPeerLinks();
    const activeEntries: CompanionDeviceEntry[] = [
      { key: signer.publicKey, role: this.role },
      ...this.peers.map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];
    const secret = newDeviceSetSecret();
    this.roster.rotateDeviceSet(secret, activeEntries);
    secret.fill(0);
    for (const revId of this.revokedIds) this.roster.revokeDevice(revId);
    this.signer = signer;
    this.deviceSeedB64 = seedB64;
    this.engine = nextEngine;
    for (const p of this.peers) this.rePairDeviceIds.add(deviceKeyZ32(fromBase64Url(p.key)));

    this.scheduleSave();
    await this.flushSave();
    if (this.enabled && this.host.online()) this.reconcilePeerLinks();
    this.host.emitState();
  }

  async setEnabled(enabled: boolean): Promise<CompanionStatusView> {
    await this.load();
    if (enabled) {
      this.throwIfLoadFailed();
      this.ensureInitialized();
      this.enabled = true;
      await this.seedFromHostState();
      this.scheduleSave();
      await this.flushSave();
      if (this.host.online()) this.reconcilePeerLinks();
    } else if (!this.loadError && this.initialized) {
      this.enabled = false;
      await this.closeAllPeerLinks();
      this.scheduleSave();
      await this.flushSave();
    }
    this.host.emitState();
    return this.status();
  }

  async markRead(params: { scope: string; upToTimestamp: number; messageId?: string }): Promise<void> {
    if (!isCompanionScope(params.scope) || (!params.scope.startsWith("chat:") && !params.scope.startsWith("group:"))) {
      if (WALLET_PREFIX.test(params.scope)) {
        throw companionRefusalError("walletMainnetForbidden", "Wallet scopes never sync over companion-sync/1");
      }
      throw companionRefusalError("invalidScope", "Read cursor scope must be chat:<id> or group:<id>");
    }
    await this.load();
    if (params.scope.startsWith("chat:") && !this.host.hasChat(params.scope.slice(5))) return;
    if (params.scope.startsWith("group:") && !this.hostHasGroup(params.scope.slice(6))) return;
    if (this.engine?.isScopeDropped(params.scope)) return;
    if (!Number.isFinite(params.upToTimestamp) || params.upToTimestamp < 0) {
      throw companionRefusalError("invalidPayload", "upToTimestamp must be a non-negative finite timestamp");
    }
    const floored = Math.floor(params.upToTimestamp);
    if (!Number.isSafeInteger(floored)) {
      throw companionRefusalError("invalidPayload", "upToTimestamp exceeds safe integer range");
    }
    const ts = Math.min(floored, this.now() + MAX_READ_CURSOR_SKEW_MS);
    let msgId = typeof params.messageId === "string" && params.messageId ? params.messageId : undefined;
    if (!msgId) {
      if (params.scope.startsWith("group:")) {
        msgId = this.host.groupReadMessageId?.(params.scope.slice(6));
      } else {
        const page = await this.host
          .storage()
          .getMessagePage(params.scope.slice(5), { limit: 1 })
          .catch(() => ({ messages: [] as StoredMessage[], more: false }));
        msgId = page.messages[0]?.id;
      }
    }
    const prev = this.readCursors.get(params.scope);
    if (prev && (ts < prev.upToTimestamp || (ts === prev.upToTimestamp && (!msgId || msgId === prev.messageId)))) return;
    const cursor: CompanionReadCursor = {
      upToTimestamp: ts,
      ...(msgId ? { messageId: msgId } : {}),
    };
    this.readCursors.set(params.scope, cursor);
    if (!this.enabled || !this.engine) {
      if (this.initialized) this.scheduleSave();
      return;
    }
    const kind = params.scope.startsWith("group:") ? "group.read" : "chat.read";
    this.appendSafe({
      scope: params.scope,
      itemId: "read-state",
      revision: this.nextRevision(params.scope, "read-state"),
      kind,
      timestamp: this.now(),
      payload: {
        upToTimestamp: ts,
        ...(msgId ? { messageId: msgId } : {}),
      },
    });
  }

  async syncNow(options: { device?: string; scopes?: readonly string[]; timeoutSeconds?: number } = {}): Promise<CompanionSyncResultView> {
    const validatedScopes: CompanionScope[] | undefined = options.scopes?.length ? [] : undefined;
    if (options.scopes) {
      for (const rawScope of options.scopes) {
        if (!isCompanionScope(rawScope)) {
          if (WALLET_PREFIX.test(rawScope)) {
            throw companionRefusalError("walletMainnetForbidden", `Wallet and Mainnet state never syncs (${rawScope})`);
          }
          throw companionRefusalError("invalidScope", `Invalid companion scope: ${rawScope}`);
        }
        validatedScopes!.push(rawScope);
      }
    }

    await this.load();
    this.throwIfLoadFailed();

    if (!this.initialized || !this.signer || !this.engine || !this.roster) {
      return {
        enabled: false,
        role: this.role,
        deviceId: null,
        scopes: {},
        scopeCounts: {},
        bufferedDeltas: 0,
        readCursors: {},
        syncedDevices: 0,
        companions: [],
        devices: [],
      };
    }

    const peerMap = new Map(this.peers.map((p) => [deviceKeyZ32(fromBase64Url(p.key)), p]));
    let targetIds: string[];
    if (options.device !== undefined && options.device.trim()) {
      const resolved = this.resolvePeerTarget(options.device, peerMap);
      if (this.revokedIds.has(resolved)) {
        throw companionRefusalError("deviceRevoked", `Device ${resolved} has been revoked`);
      }
      if (!peerMap.has(resolved)) {
        throw new Error(`companion-not-found: No enrolled companion device matching ${options.device}.`);
      }
      targetIds = [resolved];
    } else {
      targetIds = [...peerMap.keys()];
    }

    const timeoutMs = Math.max(1, options.timeoutSeconds ?? DEFAULT_SYNC_TIMEOUT_S) * 1000;
    if (this.enabled && targetIds.length > 0 && this.host.online()) {
      this.reconcilePeerLinks();
      const startEpochs = new Map<string, number>();
      for (const peerId of targetIds) {
        const st = this.links.get(peerId);
        startEpochs.set(peerId, st?.syncEpoch ?? 0);
        if (st) {
          st.link.wake({ network: true });
          if (st.session && !st.session.channel.isClosed) {
            this.sendStartSync(st, validatedScopes);
            this.sendPushUpdates(st, validatedScopes);
          }
        }
      }

      const allConverged = () =>
        this.pendingInboundBatches === 0 &&
        targetIds.every((peerId) => {
          const st = this.links.get(peerId);
          return Boolean(
            st?.session &&
              !st.session.channel.isClosed &&
              st.syncEpoch > (startEpochs.get(peerId) ?? 0) &&
              this.engine!.getPendingCountForPeer(peerId, validatedScopes) === 0,
          );
        });

      if (!allConverged()) {
        await this.waitUntil(allConverged, timeoutMs);
      }
      if (this.pendingInboundBatches > 0) {
        await this.inboundChain;
      }
      await this.flushSave();

      const devices: CompanionSyncResultDevice[] = targetIds.map((peerId) => {
        const peer = peerMap.get(peerId)!;
        const st = this.links.get(peerId);
        const connected = Boolean(st?.session && !st.session.channel.isClosed);
        const pendingDeltas = this.engine!.getPendingCountForPeer(peerId, validatedScopes);
        const synced = connected && (st?.syncEpoch ?? 0) > (startEpochs.get(peerId) ?? 0) && pendingDeltas === 0;
        return {
          deviceId: peerId,
          key: peer.key,
          role: peer.role,
          name: peer.name ?? null,
          connected,
          synced,
          peerCursors: this.engine!.getPeerCursors(peerId),
          ackedCursors: this.engine!.getAckedCursors(peerId),
          pendingDeltas,
        };
      });

      return {
        enabled: this.enabled,
        role: this.role,
        deviceId: deviceKeyZ32(this.signer.publicKey),
        scopes: this.engine.getLocalHeadCursors(),
        scopeCounts: this.scopeCounts(),
        bufferedDeltas: this.bufferedDeltaCount(),
        readCursors: this.serializeReadCursors(),
        syncedDevices: devices.filter((d) => d.synced).length,
        companions: devices,
        devices,
      };
    }

    const devices: CompanionSyncResultDevice[] = targetIds.map((peerId) => {
      const peer = peerMap.get(peerId)!;
      const st = this.links.get(peerId);
      return {
        deviceId: peerId,
        key: peer.key,
        role: peer.role,
        name: peer.name ?? null,
        connected: Boolean(st?.session && !st.session.channel.isClosed),
        synced: false,
        peerCursors: this.engine!.getPeerCursors(peerId),
        ackedCursors: this.engine!.getAckedCursors(peerId),
        pendingDeltas: this.engine!.getPendingCountForPeer(peerId, validatedScopes),
      };
    });

    return {
      enabled: this.enabled,
      role: this.role,
      deviceId: deviceKeyZ32(this.signer.publicKey),
      scopes: this.engine.getLocalHeadCursors(),
      scopeCounts: this.scopeCounts(),
      bufferedDeltas: this.bufferedDeltaCount(),
      readCursors: this.serializeReadCursors(),
      syncedDevices: 0,
      companions: devices,
      devices,
    };
  }

  async onlineChanged(online: boolean): Promise<void> {
    if (this.loadError || !this.initialized || !this.enabled || this.closed) return;
    if (online) {
      this.reconcilePeerLinks();
      for (const st of this.links.values()) st.link.wake({ network: true });
    } else {
      await this.closeAllPeerLinks();
      await this.flushSave();
      this.host.emitState();
    }
  }

  wake(network = false): void {
    if (!this.initialized || !this.enabled || !this.host.online() || this.closed) return;
    this.reconcilePeerLinks();
    for (const st of this.links.values()) {
      st.link.wake({ network });
      if (st.session && !st.session.channel.isClosed) {
        this.sendStartSync(st);
        this.sendPushUpdates(st);
      }
    }
  }

  onScreenChanged(linkId: string | null): void {
    if (!linkId || !this.enabled || !this.engine) return;
    const scope = linkId.startsWith("group:") ? linkId : `chat:${linkId}`;
    if (!isCompanionScope(scope)) return;
    void this.host
      .storage()
      .getMessagePage(linkId, { limit: 1 })
      .then((page) => {
        const newest = page.messages[0];
        if (!newest) return;
        return this.markRead({ scope, upToTimestamp: newest.timestamp, messageId: newest.id });
      })
      .catch(() => {});
  }

  /**
   * Re-applies any already-received `companion-sync/1` items held in `this.engine` when a 1:1 chat (`chat:<id>`) or
   * group (`group:<id>`) is added or joined locally after its deltas arrived.
   */
  onScopeAdded(scope: string): void {
    if (this.loadError || !this.enabled || !this.engine || !isCompanionScope(scope)) return;
    if (!scope.startsWith("chat:") && !scope.startsWith("group:")) return;
    if (this.engine.isScopeDropped(scope)) return;
    if (scope.startsWith("chat:") ? !this.host.hasChat(scope.slice(5)) : !this.hostHasGroup(scope.slice(6))) return;

    const pendingItems: CompanionDeltaRecord[] = [];
    if (scope.startsWith("chat:")) {
      const contactItem = this.engine.getItem("contacts", safeCompanionItemId(`contact:${scope.slice(5)}`));
      if (contactItem && !contactItem.deleted) pendingItems.push(contactItem);
    }
    pendingItems.push(...this.engine.getScopeSnapshot(scope));
    if (pendingItems.length === 0) return;

    this.pendingInboundBatches++;
    const run = async () => {
      try {
        await this.materializeInboundDeltaBatch(pendingItems);
      } finally {
        this.pendingInboundBatches--;
        this.notifySyncWaiters();
      }
    };
    this.inboundChain = this.inboundChain.then(run, run);
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    if (!this.loadError && this.enabled && this.engine) {
      if (this.captureStateDeltas(this.host.getState(), false)) {
        this.scheduleSave();
      }
    }
    this.closed = true;
    this.unwatchDataKey?.();
    this.unwatchDataKey = null;
    await this.closeAllPeerLinks();
    await this.flushSave();
    this.notifySyncWaiters();
  }

  // ---------- P2P GhostLink + CompanionChannel management ----------

  private resolvePeerTarget(raw: string, peerMap: ReadonlyMap<string, PersistedPeerDevice>): string {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("companion-bad-key: Device identifier cannot be empty.");
    if (validZ32Key(trimmed)) return trimmed;
    if (B64_KEY_43.test(trimmed)) {
      try {
        const bytes = fromBase64Url(trimmed);
        if (bytes.length === 32) return deviceKeyZ32(bytes);
      } catch { /* fall through */ }
    }
    const byName = [...peerMap.entries()].filter(([, p]) => p.name && p.name.toLowerCase() === trimmed.toLowerCase());
    if (byName.length === 1) return byName[0]![0];
    if (byName.length > 1) {
      throw new Error(`companion-ambiguous-device: More than one companion device is named "${trimmed}".`);
    }
    return deviceKeyZ32(decodeCompanionPublicKey(trimmed, "device"));
  }

  private waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (predicate()) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        this.syncWaiters.delete(check);
        resolve();
      };
      const check = () => {
        if (predicate()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      this.syncWaiters.add(check);
    });
  }

  private notifySyncWaiters(): void {
    for (const waiter of [...this.syncWaiters]) waiter();
  }

  private reconcilePeerLinks(): void {
    if (this.closed || !this.enabled || !this.initialized || !this.signer || !this.roster || !this.host.online()) return;
    const wanted = new Map<string, CompanionDeviceEntry>();
    for (const peer of this.peers) {
      const key = fromBase64Url(peer.key);
      const id = deviceKeyZ32(key);
      if (this.revokedIds.has(id)) continue;
      wanted.set(id, { key, role: peer.role, ...(peer.name ? { name: peer.name } : {}) });
    }
    for (const existingId of [...this.links.keys()]) {
      if (!wanted.has(existingId)) void this.closePeerLink(existingId);
    }
    for (const [peerId, entry] of wanted) {
      if (!this.links.has(peerId)) this.openPeerLink(peerId, entry);
    }
  }

  private openPeerLink(peerId: string, entry: CompanionDeviceEntry): void {
    if (!this.signer || !this.roster) return;
    const signer = this.signer;
    const d = this.roster.deviceSetSecret;
    const pairing = deviceLinkPairing(d, signer, entry.key);
    d.fill(0);

    const makePc = this.host.createPeerConnection();
    const rtc = Boolean(makePc) || typeof RTCPeerConnection !== "undefined";

    const state: PeerLinkState = {
      deviceId: peerId,
      entry,
      link: null as unknown as GhostLink,
      endpoints: [],
      startingNative: new Set(),
      agreed: false,
      syncEpoch: 0,
      stopped: false,
    };

    const savedResume = this.peerResume.get(peerId);
    const link = new GhostLink({
      ...pairing,
      deviceCapabilities: [DEVICES_CAPABILITY, COMPANION_SYNC_CAPABILITY],
      rtcAvailable: rtc,
      native: {
        automatic: true,
        ...(savedResume?.peerTransports ? { peerTransports: savedResume.peerTransports, peerFallback: true } : {}),
        ...(savedResume?.peerDescriptors ? { peerDescriptors: savedResume.peerDescriptors } : {}),
      },
      ...(savedResume?.resume ? { resume: savedResume.resume } : {}),
      packetTransports: true,
      transport: this.host.transport(),
      pollIntervals: this.host.pollIntervals(),
      madeAt: this.now(),
      autoConnect: true,
      createPeerConnection: () => {
        if (makePc) return makePc();
        if (typeof RTCPeerConnection !== "undefined") return new RTCPeerConnection(RTC_CONFIG);
        throw new ReferenceError("RTCPeerConnection is not defined");
      },
      localFetch: async () => {
        throw new Error("A companion link serves no local web app");
      },
      getServices: () => [{ id: "chat", type: "chat" }],
      getHostedHttpService: () => undefined,
      events: {
        onPairingState: (ps) => {
          if (ps.status === "ready" && ps.transport) {
            const cur = this.peerResume.get(peerId) ?? {};
            this.peerResume.set(peerId, { ...cur, resume: ps.transport });
          }
        },
        onDeviceCapabilities: (agreed) => {
          state.agreed = agreed.includes(COMPANION_SYNC_CAPABILITY);
          if (state.agreed && !state.stopped && this.links.get(peerId) === state) {
            void this.maybeInitiateHandshake(state);
          }
        },
        onDataLinkState: (linkState) => {
          if (linkState !== "open") {
            state.agreed = false;
            state.handshakeTranscript = undefined;
            state.pending = undefined;
            if (state.session && !state.session.channel.isClosed) {
              state.session.channel.close();
              state.session = undefined;
              this.host.emitState();
            }
          }
        },
        onPacketTransports: (transports, descriptors) => {
          const cur = this.peerResume.get(peerId) ?? {};
          this.peerResume.set(peerId, {
            ...cur,
            peerTransports: [...transports],
            ...(descriptors ? { peerDescriptors: { ...descriptors } } : {}),
          });
          if (!transports.includes("webrtc/1")) void this.startNativeEndpoints(state);
        },
        onRtcStalled: () => void this.startNativeEndpoints(state),
        onAnswersRefused: () => void this.startNativeEndpoints(state),
        onDeviceFrame: (frame) => this.onPeerDeviceFrame(state, frame),
      },
    });

    state.link = link;
    this.links.set(peerId, state);
    if (rtc) {
      link.start();
      // Headless CLI companion peers run HyperDHT/Iroh without WebRTC: register available native endpoints alongside.
      void this.startNativeEndpoints(state);
    } else {
      // Without WebRTC, bring native endpoints up before the first Pkarr packet so `_tr` goes out at once.
      void this.startNativeEndpoints(state).then(async () => {
        // Yield briefly so async `signDeviceTransports` populates `session.transports` before `link.start()`.
        await new Promise<void>((r) => setTimeout(r, 2));
        if (!state.stopped && this.links.get(peerId) === state) link.start();
      });
    }
  }

  private async startNativeEndpoints(state: PeerLinkState): Promise<void> {
    if (state.stopped || this.links.get(state.deviceId) !== state) return;
    const factories = this.host.nativeTransports();
    const tasks: Promise<void>[] = [];
    for (const [transport, factory] of Object.entries(factories) as [
      NativeTransport,
      ((seedB64: string) => Promise<NativeEndpoint>) | undefined,
    ][]) {
      if (!factory || state.startingNative.has(transport) || state.link.availableTransports.includes(transport)) continue;
      state.startingNative.add(transport);
      tasks.push(
        factory(createIdentity().seedB64).then(
          async (endpoint) => {
            state.startingNative.delete(transport);
            if (state.stopped || this.links.get(state.deviceId) !== state) {
              await endpoint.close().catch(() => {});
              return;
            }
            state.endpoints.push(endpoint);
            state.link.registerEndpoint(endpoint);
          },
          () => {
            state.startingNative.delete(transport);
          },
        ),
      );
    }
    await Promise.all(tasks);
  }

  private async maybeInitiateHandshake(state: PeerLinkState): Promise<void> {
    if (state.stopped || !this.enabled || !this.signer || !this.roster) return;
    const ownId = deviceKeyZ32(this.signer.publicKey);
    // Deterministic initiator selection matching `packages/cli/src/companion.ts`.
    if (ownId > state.deviceId) return;
    const transcriptHash = state.link.sessionTranscriptHash;
    if (!transcriptHash || state.handshakeTranscript === transcriptHash) return;
    state.handshakeTranscript = transcriptHash;

    const res = await CompanionChannel.initiate({
      signer: this.signer,
      role: this.role,
      peerKey: state.entry.key,
      transcriptHash,
      roster: this.roster,
    });
    if (!res.ok) {
      state.handshakeTranscript = undefined;
      if (res.error === "deviceRevoked" || res.error === "untrustedDevice") {
        await this.closePeerLink(state.deviceId);
      }
      return;
    }
    state.pending = res.value.pending;
    try {
      state.link.sendDeviceFrame(res.value.initFrame as unknown as DeviceFrame);
    } catch {
      state.handshakeTranscript = undefined;
      state.pending = undefined;
    }
  }

  private async onPeerDeviceFrame(state: PeerLinkState, frame: DeviceFrame): Promise<void> {
    if (state.stopped || !this.enabled || !this.signer || !this.roster || !this.engine) return;

    const echo = deviceEchoFrame(frame);
    if (echo) {
      try {
        state.link.sendDeviceFrame(echo);
      } catch { /* link closed */ }
      return;
    }

    if (frame.t === COMPANION_AUTH_INIT) {
      const transcriptHash = state.link.sessionTranscriptHash;
      if (!transcriptHash) return;
      const res = await CompanionChannel.respond(frame, {
        signer: this.signer,
        role: this.role,
        transcriptHash,
        roster: this.roster,
      });
      if (!res.ok) {
        if (res.error === "deviceRevoked" || res.error === "untrustedDevice") {
          await this.closePeerLink(state.deviceId);
        }
        return;
      }
      state.session?.channel.close();
      state.pending = undefined;
      state.handshakeTranscript = transcriptHash;
      state.session = new CompanionSyncSession(res.value.channel, this.engine);
      try {
        state.link.sendDeviceFrame(res.value.respFrame as unknown as DeviceFrame);
      } catch {
        state.session.channel.close();
        state.session = undefined;
        return;
      }
      if (this.rePairDeviceIds.delete(state.deviceId)) this.scheduleSave();
      this.host.emitState();
      this.sendStartSync(state);
      return;
    }

    if (frame.t === COMPANION_AUTH_RESP) {
      if (!state.pending) return;
      const pending = state.pending;
      state.pending = undefined;
      const res = pending.complete(frame);
      if (!res.ok) {
        state.handshakeTranscript = undefined;
        if (res.error === "deviceRevoked" || res.error === "untrustedDevice") {
          await this.closePeerLink(state.deviceId);
        }
        return;
      }
      state.session?.channel.close();
      state.session = new CompanionSyncSession(res.value, this.engine);
      if (this.rePairDeviceIds.delete(state.deviceId)) this.scheduleSave();
      this.host.emitState();
      this.sendStartSync(state);
      return;
    }

    if (frame.t === COMPANION_FRAME) {
      if (!state.session) return;
      const prevPeer = JSON.stringify(this.engine.getPeerCursors(state.deviceId));
      const prevAcked = JSON.stringify(this.engine.getAckedCursors(state.deviceId));
      const res = state.session.receiveFrameDetailed(frame);
      if (!res.ok) {
        if (res.error === "deviceRevoked" || res.error === "untrustedDevice" || res.error === "sessionMismatch") {
          await this.closePeerLink(state.deviceId);
        }
        return;
      }

      // Send sealed replies synchronously in the exact AEAD counter order they were sealed, before any async storage work.
      for (const reply of res.value.replies) {
        try {
          state.link.sendDeviceFrame(reply as unknown as DeviceFrame);
        } catch {
          return;
        }
      }

      const msgKind = res.value.message.type;
      try {
        if (
          msgKind === "sync.delta" &&
          !res.value.message.hasMore &&
          res.value.message.items.length > 0 &&
          this.engine.getPendingCountForPeer(state.deviceId) > 0
        ) {
          this.sendPushUpdates(state);
        }

        if (msgKind === "sync.delta") {
          let droppedAny = false;
          const undroppedScopes: CompanionScope[] = [];
          for (const item of res.value.message.items) {
            if (item.scope !== "contacts") continue;
            if (typeof item.payload.chat === "string") {
              const chatId = item.payload.chat;
              const chatScope = `chat:${chatId}`;
              if (!isCompanionScope(chatScope) || !this.engine.isScopeDropped(chatScope)) continue;
              if (!item.deleted && this.host.hasChat(chatId) && this.engine.getItem("contacts", item.itemId)) {
                if (this.engine.undropScope(chatScope)) undroppedScopes.push(chatScope);
              } else {
                this.purgeScope(chatScope);
                droppedAny = true;
              }
            } else if (typeof item.payload.group === "string") {
              const groupId = item.payload.group;
              const groupScope = `group:${groupId}`;
              if (!isCompanionScope(groupScope) || !this.engine.isScopeDropped(groupScope)) continue;
              if (!item.deleted && this.hostHasGroup(groupId) && this.engine.getItem("contacts", item.itemId)) {
                this.groupShapes.delete(groupId);
                if (this.engine.undropScope(groupScope)) undroppedScopes.push(groupScope);
              } else {
                this.purgeScope(groupScope);
                droppedAny = true;
              }
            }
          }
          if (droppedAny) {
            this.seedDroppedShapesFromState(this.host.getState());
          }
          if (undroppedScopes.length > 0) {
            const uniqueScopes = [...new Set(undroppedScopes)];
            for (const linkState of this.links.values()) {
              this.sendStartSync(linkState, uniqueScopes);
            }
          }
          if (res.value.message.items.length > 0) {
            const batchItems = res.value.message.items;
            this.pendingInboundBatches++;
            const run = async () => {
              try {
                await this.materializeInboundDeltaBatch(batchItems);
              } finally {
                this.pendingInboundBatches--;
              }
            };
            this.inboundChain = this.inboundChain.then(run, run);
            await this.inboundChain;
          }
        } else if (this.pendingInboundBatches > 0) {
          await this.inboundChain;
        }
      } finally {
        const nextPeer = JSON.stringify(this.engine.getPeerCursors(state.deviceId));
        const nextAcked = JSON.stringify(this.engine.getAckedCursors(state.deviceId));
        const changed = nextPeer !== prevPeer || nextAcked !== prevAcked;
        const isHelloContinuation =
          msgKind === "sync.ack" && res.value.message.batchId === COMPANION_HELLO_MORE_BATCH_ID;
        const finishedBatch =
          !isHelloContinuation &&
          ((msgKind === "sync.delta" && !res.value.message.hasMore) ||
            (msgKind === "sync.ack" && res.value.replies.length === 0));

        if (changed || (msgKind === "sync.delta" && res.value.message.items.length > 0)) {
          this.scheduleSave();
          this.host.emitState();
        }
        if (finishedBatch) {
          state.syncEpoch++;
        }
        if (finishedBatch || changed) {
          this.notifySyncWaiters();
        }
      }
    }
  }

  private sendStartSync(state: PeerLinkState, scopes?: CompanionScope[]): void {
    if (!state.session || state.session.channel.isClosed) return;
    const hello = state.session.startSync({
      ...(scopes ? { scopes } : {}),
      maxBatchBytes: LINK_MAX_BATCH_BYTES,
      maxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    if (!hello.ok) return;
    try {
      state.link.sendDeviceFrame(hello.value as unknown as DeviceFrame);
    } catch { /* link closed in flight */ }
  }

  private sendPushUpdates(state: PeerLinkState, scopes?: CompanionScope[]): void {
    if (!state.session || state.session.channel.isClosed) return;
    const pushed = state.session.pushUpdates({
      ...(scopes ? { scopes } : {}),
      maxBatchBytes: LINK_MAX_BATCH_BYTES,
      maxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    if (!pushed.ok || !pushed.value) return;
    try {
      state.link.sendDeviceFrame(pushed.value as unknown as DeviceFrame);
    } catch { /* link closed in flight */ }
  }

  private pushToConnectedPeers(scopes?: CompanionScope[]): void {
    for (const state of this.links.values()) {
      if (state.session && !state.session.channel.isClosed) {
        this.sendPushUpdates(state, scopes);
      }
    }
  }

  private async closePeerLink(peerId: string): Promise<void> {
    const state = this.links.get(peerId);
    if (!state) return;
    this.links.delete(peerId);
    state.stopped = true;
    state.session?.channel.close();
    state.session = undefined;
    state.pending = undefined;
    await state.link.stop(false).catch(() => {});
    await Promise.all(state.endpoints.splice(0).map((ep) => ep.close().catch(() => {})));
  }

  private async closeAllPeerLinks(): Promise<void> {
    await Promise.all([...this.links.keys()].map((id) => this.closePeerLink(id)));
  }

  // ---------- Inbound delta materialization into GhostlyNode ----------

  private async materializeInboundDeltaBatch(items: readonly CompanionDeltaRecord[]): Promise<void> {
    if (!this.engine) return;
    const ownId = this.signer ? deviceKeyZ32(this.signer.publicKey) : "";
    const changedMsgIds = new Map<string, Set<string>>();
    const changedGroupReadScopes = new Set<CompanionScope>();
    let stateTouched = false;
    const settingsPatch: Partial<Settings> = {};
    let hasSettingsPatch = false;

      const markMsgChanged = (linkId: string, msgId: string) => {
        let set = changedMsgIds.get(linkId);
        if (!set) {
          set = new Set();
          changedMsgIds.set(linkId, set);
        }
        set.add(msgId);
      };

      // Deduplicate by (scope, itemId) and order so messages/edits apply before reactions/pins/deletes.
      const phaseOf = (r: CompanionDeltaRecord): number => {
        if (r.scope === "contacts") return 0;
        if (r.scope === "settings") return 1;
        if (r.kind === "chat.pin" || (r.kind === "group.meta" && r.itemId === "pin")) return 5;
        if (r.kind === "group.meta" || r.kind === "group.checkpoint") return 2;
        if (r.kind === "chat.message" || r.kind === "chat.edit" || r.kind === "group.message" || r.kind === "group.edit") {
          return 3;
        }
        if (r.kind === "chat.reaction" || r.kind === "group.reaction") return 4;
        if (r.kind === "chat.delete" || r.kind === "group.delete") return 6;
        return 7;
      };
      const msgOrderTs = (r: CompanionDeltaRecord): number =>
        typeof r.payload.timestamp === "number" && Number.isFinite(r.payload.timestamp) ? r.payload.timestamp : r.timestamp;
      const parseReactionTarget = (r: CompanionDeltaRecord): { msgId: string; by: string } | null => {
        let msgId = typeof r.payload.messageId === "string" ? r.payload.messageId : "";
        let by = typeof r.payload.by === "string" ? r.payload.by : "";
        if ((!msgId || !by) && r.itemId.startsWith("rx:") && !r.itemId.startsWith("h_")) {
          const rest = r.itemId.slice(3);
          const sep = rest.lastIndexOf(":");
          if (sep > 0 && sep < rest.length - 1) {
            if (!msgId) msgId = rest.slice(0, sep);
            if (!by) by = rest.slice(sep + 1);
          }
        }
        return msgId && by ? { msgId, by } : null;
      };

      const ordered = [...items].sort((a, b) => {
        const pa = phaseOf(a);
        const pb = phaseOf(b);
        if (pa !== pb) return pa - pb;
        if (pa === 3) {
          const ta = msgOrderTs(a);
          const tb = msgOrderTs(b);
          if (ta !== tb) return ta - tb;
        }
        return a.seq - b.seq;
      });
      const maxAllowedTs = this.now() + MAX_READ_CURSOR_SKEW_MS;

      for (const item of ordered) {
        try {
          const revKey = `${item.scope}\0${item.itemId}`;
          const prevRev = this.revisions.get(revKey) ?? 0;
          if (item.revision > prevRev) this.setRevision(revKey, item.revision);

          const winner = this.engine.getItem(item.scope, item.itemId);
          if (winner && winner.revision > (this.revisions.get(revKey) ?? 0)) {
            this.setRevision(revKey, winner.revision);
          }

          // Skip stale items that lost tie-breaking in CompanionSyncEngine.
          if (item.deleted) {
            if (winner !== undefined) continue;
          } else {
            if (!winner || winner.digest !== item.digest || winner.revision !== item.revision) continue;
          }

          if (item.scope === "contacts") {
            if (item.deleted || item.kind === "contact.remove") continue;
            const linkId = typeof item.payload.chat === "string" ? item.payload.chat : "";
            if (!linkId || !this.host.hasChat(linkId)) continue;
            const peer = typeof item.payload.peer === "string" && item.payload.peer ? item.payload.peer : null;
            const label = typeof item.payload.label === "string" ? item.payload.label : null;
            const peerNick = typeof item.payload.peerName === "string" ? item.payload.peerName : null;
            const verified = item.payload.verified === true;
            const applied = await this.host.applyContactDelta({ linkId, peer, label, peerNick, verified });
            const shape =
              this.host.contactShape?.(linkId) ?? `${peer ?? ""}|${label ?? ""}|${peerNick ?? ""}|${verified ? 1 : 0}`;
            this.contactShapes.set(linkId, shape);
            if (applied) {
              stateTouched = true;
            }
            continue;
          }

          if (item.scope === "settings") {
            if (item.deleted || item.kind === "setting.delete") continue;
            const key = typeof item.payload.key === "string" ? item.payload.key : item.itemId;
            if (!INBOUND_SAFE_SETTING_KEYS.has(key)) continue;
            const val = item.payload.value;
            if (key === "nick" && typeof val === "string") {
              settingsPatch.nick = val;
              this.settingShapes.set(key, JSON.stringify(val));
              hasSettingsPatch = true;
            } else if (typeof val === "boolean" && key !== "nick") {
              (settingsPatch as Record<string, unknown>)[key] = val;
              this.settingShapes.set(key, JSON.stringify(val));
              hasSettingsPatch = true;
            }
            continue;
          }

          if (item.scope.startsWith("chat:")) {
            const linkId = item.scope.slice(5);
            // Never resurrect messages, pins, reactions, or read cursors for a removed/unheld 1:1 chat.
            if (!linkId || this.engine.isScopeDropped(item.scope) || !this.host.hasChat(linkId)) continue;

            if (item.kind === "chat.read") {
              const rawTs = item.payload.upToTimestamp;
              if (typeof rawTs !== "number" || !Number.isSafeInteger(rawTs) || rawTs < 0) continue;
              const ts = Math.min(rawTs, maxAllowedTs);
              const msgId = typeof item.payload.messageId === "string" && item.payload.messageId ? item.payload.messageId : undefined;
              const nextCur: CompanionReadCursor = { upToTimestamp: ts, ...(msgId ? { messageId: msgId } : {}) };
              const prev = this.readCursors.get(item.scope);
              if (!prev || ts > prev.upToTimestamp || (ts === prev.upToTimestamp && msgId && msgId !== prev.messageId)) {
                this.readCursors.set(item.scope, nextCur);
              }
              if (item.authorDevice !== ownId) {
                const prevIn = this.inboundReadCursors.get(item.scope);
                if (!prevIn || ts > prevIn.upToTimestamp || (ts === prevIn.upToTimestamp && msgId && msgId !== prevIn.messageId)) {
                  this.inboundReadCursors.set(item.scope, nextCur);
                  stateTouched = true;
                }
              }
              continue;
            }

            if (item.kind === "chat.pin") {
              if (item.authorDevice === ownId) continue;
              if (item.deleted || !item.payload.ref) {
                const unpinned: StoredPin = {
                  id: "",
                  n: typeof item.payload.n === "number" ? item.payload.n : item.revision,
                  by: typeof item.payload.by === "string" ? item.payload.by : "me",
                  at: item.timestamp,
                };
                this.chatPinShapes.set(linkId, "|1");
                if (await this.host.applyChatPinDelta({ linkId, pin: unpinned })) stateTouched = true;
              } else {
                const ref = String(item.payload.ref);
                const messageId = typeof item.payload.messageId === "string" ? item.payload.messageId : undefined;
                const by = typeof item.payload.by === "string" ? item.payload.by : "me";
                const pin: StoredPin = {
                  id: ref,
                  n: typeof item.payload.n === "number" ? item.payload.n : item.revision,
                  by,
                  at: item.timestamp,
                  ...(messageId ? { messageId } : {}),
                };
                const applied = await this.host.applyChatPinDelta({ linkId, pin });
                const shown = this.host.chatPin?.(linkId);
                if (shown !== undefined) {
                  this.chatPinShapes.set(linkId, `${shown.id}|${shown.id ? 0 : 1}`);
                } else if (applied) {
                  this.chatPinShapes.set(linkId, `${ref}|0`);
                }
                if (applied) stateTouched = true;
              }
              continue;
            }

            if (item.kind === "chat.delete") {
              const msgId = typeof item.payload.id === "string" ? item.payload.id : item.itemId;
              const existed = await this.host.storage().getMessage(linkId, msgId);
              await this.host.noteSyncedDelete(linkId, msgId, existed, item.payload.everyone !== false);
              if (existed) markMsgChanged(linkId, msgId);
              stateTouched = true;
              continue;
            }

            if (item.kind === "chat.reaction") {
              const target = parseReactionTarget(item);
              if (!target) continue;
              const { msgId, by } = target;
              const emoji = item.deleted ? "" : typeof item.payload.emoji === "string" ? item.payload.emoji : "";
              setBounded(this.reactionShapes, `${item.scope}\0${msgId}\0${by}`, emoji, MAX_TRACKED_REACTION_SHAPES);
              const patched = await this.host.storage().patchMessage(linkId, msgId, (stored) => {
                const cur = stored.reactions?.[by];
                if (cur && cur.e === emoji && cur.at >= item.timestamp) return null;
                const nextReaction: MessageReaction = {
                  e: emoji,
                  n: Math.max((cur?.n ?? 0) + 1, item.revision),
                  at: item.timestamp,
                };
                return { reactions: { ...(stored.reactions ?? {}), [by]: nextReaction } };
              });
              if (patched) {
                markMsgChanged(linkId, msgId);
                await this.host.noteSyncedReaction?.(linkId, patched, by, emoji, item.timestamp);
                stateTouched = true;
              }
              const mine = by === "me" ? patched?.reactions?.me?.n : undefined;
              if (mine !== undefined) await this.host.noteSyncedMine?.(linkId, mine);
              continue;
            }

            if (item.kind === "chat.message" || item.kind === "chat.edit") {
              const msgId = typeof item.payload.id === "string" ? item.payload.id : item.itemId;
              if (!msgId || this.host.isMessageDeleted(linkId, msgId)) continue;
              const existing = await this.host.storage().getMessage(linkId, msgId);
              const built = await this.buildSyncedChatMessage(linkId, msgId, item, existing);
              if (!built) continue;
              await this.host.noteSyncedMessage(linkId, built, existing);
              markMsgChanged(linkId, msgId);
              stateTouched = true;
              continue;
            }
          }

          if (item.scope.startsWith("group:")) {
            const groupId = item.scope.slice(6);
            // Never resurrect messages, reactions, or read cursors for a left or forgotten group.
            if (!groupId || this.engine.isScopeDropped(item.scope) || !this.hostHasGroup(groupId)) continue;
            const storageLinkId = `group:${groupId}`;

            if (item.kind === "group.checkpoint") {
              continue;
            }

            if (item.kind === "group.meta") {
              if (item.itemId === "pin" && this.host.applyGroupPinDelta) {
                if (item.authorDevice === ownId) continue;
                const pinAt = Math.min(Math.max(1, item.timestamp || this.now()), maxAllowedTs);
                const hasExplicitN =
                  typeof item.payload.n === "number" && Number.isSafeInteger(item.payload.n) && item.payload.n > 0;
                const n = hasExplicitN ? (item.payload.n as number) : item.revision;
                const k = typeof item.payload.k === "string" && item.payload.k ? item.payload.k : undefined;
                const sig = typeof item.payload.sig === "string" && item.payload.sig ? item.payload.sig : undefined;
                const by = typeof item.payload.by === "string" ? item.payload.by : "me";
                let targetPin: StoredPin;
                let targetShape: string;
                if (item.deleted || !item.payload.ref) {
                  targetPin = {
                    id: "",
                    n,
                    by,
                    at: pinAt,
                    ...(k ? { k } : {}),
                    ...(sig ? { sig } : {}),
                  };
                  targetShape = `|1|${hasExplicitN ? n : ""}|${sig ?? ""}`;
                } else {
                  const ref = String(item.payload.ref);
                  const messageId = typeof item.payload.messageId === "string" ? item.payload.messageId : undefined;
                  targetPin = {
                    id: ref,
                    n,
                    by,
                    at: pinAt,
                    ...(messageId ? { messageId } : {}),
                    ...(k ? { k } : {}),
                    ...(sig ? { sig } : {}),
                  };
                  targetShape = `${ref}|0|${hasExplicitN ? n : ""}|${sig ?? ""}`;
                }
                const applied = await this.host.applyGroupPinDelta({ groupId, pin: targetPin, hasExplicitN });
                if (this.host.groupPin) {
                  const standing = this.host.groupPin(groupId);
                  if (standing) {
                    this.groupPinShapes.set(
                      groupId,
                      `${standing.id}|${standing.id ? 0 : 1}|${standing.n ?? ""}|${standing.sig ?? ""}`,
                    );
                  }
                } else if (applied) {
                  this.groupPinShapes.set(groupId, targetShape);
                }
                if (applied) stateTouched = true;
              }
              continue;
            }

            if (item.kind === "group.read") {
              const rawTs = item.payload.upToTimestamp;
              if (typeof rawTs !== "number" || !Number.isSafeInteger(rawTs) || rawTs < 0) continue;
              const ts = Math.min(rawTs, maxAllowedTs);
              const msgId = typeof item.payload.messageId === "string" && item.payload.messageId ? item.payload.messageId : undefined;
              const nextCur: CompanionReadCursor = { upToTimestamp: ts, ...(msgId ? { messageId: msgId } : {}) };
              const prev = this.readCursors.get(item.scope);
              if (!prev || ts > prev.upToTimestamp || (ts === prev.upToTimestamp && msgId && msgId !== prev.messageId)) {
                this.readCursors.set(item.scope, nextCur);
              }
              if (item.authorDevice !== ownId) {
                const prevIn = this.inboundReadCursors.get(item.scope);
                if (!prevIn || ts > prevIn.upToTimestamp || (ts === prevIn.upToTimestamp && msgId && msgId !== prevIn.messageId)) {
                  this.inboundReadCursors.set(item.scope, nextCur);
                  changedGroupReadScopes.add(item.scope);
                  stateTouched = true;
                }
              }
              continue;
            }

            if (item.kind === "group.delete") {
              const msgId = typeof item.payload.id === "string" ? item.payload.id : item.itemId;
              const existed = await this.host.storage().getMessage(storageLinkId, msgId);
              await this.host.noteSyncedDelete(storageLinkId, msgId, existed, item.payload.everyone !== false);
              if (existed) markMsgChanged(storageLinkId, msgId);
              stateTouched = true;
              continue;
            }

            if (item.kind === "group.reaction") {
              const target = parseReactionTarget(item);
              if (!target) continue;
              const { msgId, by } = target;
              const emoji = item.deleted ? "" : typeof item.payload.emoji === "string" ? item.payload.emoji : "";
              setBounded(this.reactionShapes, `${item.scope}\0${msgId}\0${by}`, emoji, MAX_TRACKED_REACTION_SHAPES);
              const patched = await this.host.storage().patchMessage(storageLinkId, msgId, (stored) => {
                const cur = stored.reactions?.[by];
                if (cur && cur.e === emoji && cur.at >= item.timestamp) return null;
                const nextReaction: MessageReaction = {
                  e: emoji,
                  n: Math.max((cur?.n ?? 0) + 1, item.revision),
                  at: item.timestamp,
                };
                return { reactions: { ...(stored.reactions ?? {}), [by]: nextReaction } };
              });
              if (patched) {
                markMsgChanged(storageLinkId, msgId);
                await this.host.noteSyncedReaction?.(storageLinkId, patched, by, emoji, item.timestamp);
                stateTouched = true;
              }
              const mine = by === "me" ? patched?.reactions?.me?.n : undefined;
              if (mine !== undefined) await this.host.noteSyncedMine?.(storageLinkId, mine);
              continue;
            }

            if (item.kind === "group.message" || item.kind === "group.edit") {
              const msgId = typeof item.payload.id === "string" ? item.payload.id : item.itemId;
              if (!msgId || this.host.isMessageDeleted(storageLinkId, msgId)) continue;
              const existing = await this.host.storage().getMessage(storageLinkId, msgId);
              const built = this.buildSyncedGroupMessage(storageLinkId, msgId, item, existing);
              if (!built) continue;
              await this.host.noteSyncedMessage(storageLinkId, built, existing);
              markMsgChanged(storageLinkId, msgId);
              stateTouched = true;
            }
          }
        } catch {
          // Isolate per-item storage/validation failures so remaining batch items still materialize.
        }
      }

      if (this.host.resolveGroupReadAt && changedGroupReadScopes.size > 0) {
        for (const scope of changedGroupReadScopes) {
          const cur = this.inboundReadCursors.get(scope);
          if (!cur || !scope.startsWith("group:")) continue;
          const groupId = scope.slice(6);
          const resolved = this.host.resolveGroupReadAt(groupId, cur.upToTimestamp, cur.messageId);
          const prevEff = this.effectiveGroupReads.get(scope) ?? 0;
          if (resolved > prevEff) {
            this.effectiveGroupReads.set(scope, resolved);
            stateTouched = true;
          }
        }
      }

      if (hasSettingsPatch) {
        try {
          if (await this.host.applySafeSettings(settingsPatch)) stateTouched = true;
        } catch { /* ignore refused settings patch */ }
      }

      for (const [linkId, ids] of changedMsgIds) {
        try {
          await this.host.notifyMessagesChanged(linkId, [...ids]);
        } catch { /* ignore per-link notification error */ }
      }

      if (stateTouched) {
        this.host.emitState();
      }
  }

  private async buildSyncedChatMessage(
    linkId: string,
    msgId: string,
    item: CompanionDeltaRecord,
    existing: StoredMessage | undefined,
  ): Promise<StoredMessage | null> {
    const text = typeof item.payload.text === "string" ? item.payload.text : existing?.text ?? "";
    const sender: "me" | "peer" =
      item.payload.from === "me"
        ? "me"
        : item.payload.from === "peer"
          ? "peer"
          : existing?.sender ?? (msgId.startsWith("peer_") ? "peer" : "peer");
    const timestamp =
      existing?.timestamp ??
      (typeof item.payload.timestamp === "number" ? Math.max(0, Math.floor(item.payload.timestamp)) : item.timestamp);
    const sentAt =
      typeof item.payload.sentAt === "number" ? Math.floor(item.payload.sentAt) : existing?.sentAt;
    const nick = typeof item.payload.nick === "string" ? item.payload.nick : existing?.nick;
    const forwarded = readForwarded(item.payload.forwarded) ?? existing?.forwarded;
    const wireId = existing?.wireId ?? (msgId.startsWith("peer_") ? msgId.slice(5) : undefined);

    const isEdit = item.kind === "chat.edit" || typeof item.payload.edits === "number";
    const editSeq = typeof item.payload.edits === "number" ? Math.max(1, Math.floor(item.payload.edits)) : Math.max(1, item.revision - 1);

    if (existing && !isEdit && (existing.text === text || existing.edit)) return null;
    if (existing?.edit && isEdit && existing.edit.seq > editSeq) return null;
    if (existing?.edit && isEdit && existing.edit.seq === editSeq && existing.text === text) return null;

    let replyTo = existing?.replyTo;
    if (!replyTo && typeof item.payload.replyToId === "string" && item.payload.replyToId) {
      const replyId = item.payload.replyToId;
      const quoted = await this.host.storage().getMessage(linkId, replyId);
      replyTo = {
        id: replyId,
        snippet: quoted ? quoted.text.slice(0, 120) : "",
        ...(quoted ? { from: quoted.sender, messageId: quoted.id } : {}),
      };
    }

    const rawFile = item.payload.file;
    const file =
      existing?.file ??
      (rawFile && typeof rawFile === "object" && !Array.isArray(rawFile) && typeof (rawFile as Record<string, unknown>).id === "string"
        ? {
            id: String((rawFile as Record<string, unknown>).id),
            name: typeof (rawFile as Record<string, unknown>).name === "string" ? String((rawFile as Record<string, unknown>).name) : "",
            size: typeof (rawFile as Record<string, unknown>).size === "number" ? Number((rawFile as Record<string, unknown>).size) : 0,
            mime:
              typeof (rawFile as Record<string, unknown>).mime === "string"
                ? String((rawFile as Record<string, unknown>).mime)
                : "application/octet-stream",
          }
        : undefined);

    const history = existing
      ? existing.text !== text
        ? [...(existing.edit?.history ?? []), { at: existing.edit?.at ?? existing.timestamp, text: existing.text }].slice(-10)
        : (existing.edit?.history ?? [])
      : [];

    return {
      ...(existing ?? {}),
      id: msgId,
      linkId,
      sender,
      text,
      timestamp,
      via: existing?.via ?? "datalink",
      ...(sender === "me" ? { delivery: existing?.delivery ?? "sent" } : {}),
      ...(wireId ? { wireId } : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(nick !== undefined ? { nick } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(forwarded !== undefined ? { forwarded } : {}),
      ...(file ? { file } : {}),
      ...(isEdit
        ? {
            edit: {
              seq: editSeq,
              at: item.timestamp,
              ...(sender === "peer" ? { heardAt: this.now() } : {}),
              history,
            },
          }
        : {}),
    };
  }

  private buildSyncedGroupMessage(
    storageLinkId: string,
    msgId: string,
    item: CompanionDeltaRecord,
    existing: StoredMessage | undefined,
  ): StoredMessage | null {
    const text = typeof item.payload.text === "string" ? item.payload.text : existing?.text ?? "";
    const sender: "me" | "peer" =
      item.payload.from === "me" ? "me" : item.payload.from === "peer" ? "peer" : existing?.sender ?? "peer";
    const timestamp =
      existing?.timestamp ??
      (typeof item.payload.timestamp === "number" ? Math.max(0, Math.floor(item.payload.timestamp)) : item.timestamp);
    const member = typeof item.payload.member === "string" ? item.payload.member : existing?.member;
    const nick = typeof item.payload.nick === "string" ? item.payload.nick : existing?.nick;
    const forwarded = readForwarded(item.payload.forwarded) ?? existing?.forwarded;

    const isEdit = item.kind === "group.edit" || typeof item.payload.edits === "number";
    const mentioned =
      typeof item.payload.mentioned === "boolean"
        ? item.payload.mentioned
        : isEdit
          ? Boolean(existing?.mentioned)
          : false;
    const mentionedByEdit =
      mentioned &&
      (item.payload.mentionedByEdit === true ||
        (isEdit && existing !== undefined && !existing.mentioned) ||
        (isEdit && existing !== undefined && Boolean(existing.mentionedByEdit)));
    const editSeq = typeof item.payload.edits === "number" ? Math.max(1, Math.floor(item.payload.edits)) : Math.max(1, item.revision - 1);

    if (existing && !isEdit && (existing.text === text || existing.edit)) return null;
    if (existing?.edit && isEdit && existing.edit.seq > editSeq) return null;
    if (existing?.edit && isEdit && existing.edit.seq === editSeq && existing.text === text && Boolean(existing.mentioned) === mentioned) {
      return null;
    }

    const history = existing
      ? existing.text !== text
        ? [...(existing.edit?.history ?? []), { at: existing.edit?.at ?? existing.timestamp, text: existing.text }].slice(-10)
        : (existing.edit?.history ?? [])
      : [];

    const { mentioned: _prevMentioned, mentionedByEdit: _prevMentionedByEdit, ...restExisting } = existing ?? {};
    return {
      ...restExisting,
      id: msgId,
      linkId: storageLinkId,
      sender,
      text,
      timestamp,
      via: existing?.via ?? "datalink",
      ...(existing?.heardAt !== undefined ? { heardAt: existing.heardAt } : { heardAt: this.now() }),
      ...(member ? { member } : {}),
      ...(nick ? { nick } : {}),
      ...(forwarded !== undefined ? { forwarded } : {}),
      ...(mentioned ? { mentioned: true as const, ...(mentionedByEdit ? { mentionedByEdit: true as const } : {}) } : {}),
      ...(isEdit
        ? {
            edit: {
              seq: editSeq,
              at: item.timestamp,
              ...(sender === "peer" ? { heardAt: this.now() } : {}),
              history,
            },
          }
        : {}),
    };
  }

  // ---------- Baseline & live outbound capture from GhostlyNode ----------

  private purgeScope(scope: CompanionScope): boolean {
    const dropped = this.engine?.dropScope(scope) ?? false;
    const removedRead = this.readCursors.delete(scope);
    const removedInboundRead = this.inboundReadCursors.delete(scope);
    this.effectiveGroupReads.delete(scope);
    if (scope.startsWith("chat:")) {
      this.chatPinShapes.delete(scope.slice(5));
    } else if (scope.startsWith("group:")) {
      this.groupPinShapes.delete(scope.slice(6));
    }
    let removedRevs = false;
    const prefix = `${scope}\0`;
    for (const key of [...this.revisions.keys()]) {
      if (key.startsWith(prefix)) {
        this.revisions.delete(key);
        removedRevs = true;
      }
    }
    if (removedRevs) this.unsavedScopes.add(scope);
    for (const key of [...this.reactionShapes.keys()]) {
      if (key.startsWith(prefix)) {
        this.reactionShapes.delete(key);
      }
    }
    return dropped || removedRead || removedInboundRead || removedRevs;
  }

  private async seedFromHostState(): Promise<void> {
    if (this.loadError || !this.enabled || !this.engine) return;
    const current = this.host.getState();
    this.seedDroppedShapesFromState(current);
    this.captureStateDeltas(current, false);

    for (const link of current.links) {
      const scope = `chat:${link.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope) || !this.host.hasChat(link.id)) continue;
      const page = await this.host
        .storage()
        .getMessagePage(link.id, { limit: 50 })
        .catch(() => ({ messages: [] as StoredMessage[], more: false }));
      for (const msg of page.messages) {
        this.captureStoredMessage(link.id, msg, false);
      }
    }

    for (const group of current.groups) {
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope) || !this.hostHasGroup(group.id)) continue;
      const storageLinkId = `group:${group.id}`;
      const page = await this.host
        .storage()
        .getMessagePage(storageLinkId, { limit: 50 })
        .catch(() => ({ messages: [] as StoredMessage[], more: false }));
      for (const msg of page.messages) {
        this.captureStoredMessage(storageLinkId, msg, false);
      }
    }
  }

  /**
   * `removal`: whether the rows `deletedIds` names went by a delete for everyone (mine, or the author's removal: `true`)
   * or by a delete here only (`false`); unknown (`undefined`) says what it said before the flag, for everyone. Each
   * `*.delete` item says it as `everyone` (WISP 07 § Delete items), so my other devices sweep a pin and the quotes of it
   * only for a removal. A removal of a row already deleted here says it again, now for everyone.
   */
  onMessagesChanged(linkId: string, messages: readonly StoredMessage[], deletedIds: readonly string[], removal?: boolean): void {
    if (this.loadError || !this.enabled || !this.engine) return;
    const isGroup = linkId.startsWith("group:");
    const scope = isGroup ? linkId : `chat:${linkId}`;
    if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope)) return;
    if (isGroup ? !this.hostHasGroup(linkId.slice(6)) : !this.host.hasChat(linkId)) return;

    let changed = false;
    for (const msg of messages) {
      if (this.captureStoredMessage(linkId, msg, false)) changed = true;
    }
    for (const deletedId of deletedIds) {
      const itemId = safeCompanionItemId(deletedId);
      if (this.engine.hasTombstone(scope, itemId) && !(removal === true && this.engine.getWinning(scope, itemId)?.payload.everyone === false)) continue;
      if (
        this.appendSafe(
          {
            scope,
            itemId,
            revision: this.nextRevision(scope, itemId),
            kind: isGroup ? "group.delete" : "chat.delete",
            timestamp: this.now(),
            deleted: true,
            payload: { id: deletedId, everyone: removal !== false },
          },
          false,
        )
      ) {
        changed = true;
      }
    }

    if (changed) {
      this.scheduleSave();
      this.pushToConnectedPeers([scope]);
    }
  }

  onStateEmitted(state: EngineState): void {
    if (this.loadError || !this.enabled || !this.engine || this.pendingInboundBatches > 0) return;
    if (this.captureStateDeltas(state, false)) {
      this.scheduleSave();
      this.pushToConnectedPeers();
    }
  }

  private captureStoredMessage(linkId: string, msg: StoredMessage, persistEach: boolean): boolean {
    if (!this.enabled || !this.engine) return false;
    // Never replicate payment rows, join notices, or membership event lines.
    if (msg.paymentId || msg.groupPay || msg.joinLine || msg.event) return false;

    const isGroup = linkId.startsWith("group:");
    const scope = isGroup ? linkId : `chat:${linkId}`;
    if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope)) return false;

    let changed = false;
    const ownId = this.signer ? deviceKeyZ32(this.signer.publicKey) : "";
    const itemId = safeCompanionItemId(msg.id);
    const existing = this.engine.getItem(scope, itemId);
    const editSeq = msg.edit && !(msg.sender === "me" && msg.edit.restore) ? msg.edit.seq : 0;
    const prevEdits = typeof existing?.payload.edits === "number" ? existing.payload.edits : 0;
    const kind = editSeq > 0 ? (isGroup ? "group.edit" : "chat.edit") : isGroup ? "group.message" : "chat.message";
    const minRev = 1 + editSeq;

    const holdPeerContent =
      existing !== undefined &&
      !existing.deleted &&
      (prevEdits > editSeq || (existing.authorDevice !== ownId && prevEdits === editSeq));
    const sameContent =
      holdPeerContent ||
      (existing !== undefined &&
        existing.kind === kind &&
        existing.payload.text === msg.text &&
        (editSeq === 0 || existing.payload.edits === editSeq));

    if (!sameContent) {
      const payload = isGroup ? this.storedGroupPayload(msg, editSeq) : this.storedChatPayload(msg, editSeq);
      if (
        this.appendSafe(
          {
            scope,
            itemId,
            revision: this.nextRevision(scope, itemId, minRev),
            kind,
            timestamp: Math.max(0, Math.floor(editSeq > 0 ? (msg.edit?.at ?? msg.timestamp) : msg.timestamp)),
            payload,
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    if (msg.reactions) {
      for (const [by, rx] of Object.entries(msg.reactions)) {
        const shapeKey = `${scope}\0${msg.id}\0${by}`;
        const prevEmoji = this.reactionShapes.get(shapeKey);
        if (prevEmoji === rx.e) continue;
        setBounded(this.reactionShapes, shapeKey, rx.e, MAX_TRACKED_REACTION_SHAPES);
        const rxItemId = safeCompanionItemId(`rx:${msg.id}:${by}`);
        const curRx = this.engine.getItem(scope, rxItemId);
        if (rx.e === "" && !curRx) continue;
        if (curRx && !curRx.deleted && curRx.payload.emoji === rx.e) continue;
        if (
          this.appendSafe(
            {
              scope,
              itemId: rxItemId,
              revision: this.nextRevision(scope, rxItemId, Math.max(1, rx.n)),
              kind: isGroup ? "group.reaction" : "chat.reaction",
              timestamp: Math.max(0, Math.floor(rx.at || this.now())),
              deleted: rx.e === "",
              payload: {
                messageId: msg.id,
                by,
                emoji: rx.e,
              },
            },
            persistEach,
          )
        ) {
          changed = true;
        }
      }
    }

    return changed;
  }

  private storedChatPayload(msg: StoredMessage, editSeq: number): { [key: string]: JsonValue } {
    const replyToId = msg.replyTo?.messageId ?? msg.replyTo?.id;
    return {
      id: msg.id,
      from: msg.sender,
      text: msg.text,
      timestamp: Math.max(0, Math.floor(msg.timestamp)),
      ...(editSeq > 0 ? { edits: editSeq } : {}),
      ...(typeof msg.sentAt === "number" ? { sentAt: Math.floor(msg.sentAt) } : {}),
      ...(typeof msg.nick === "string" ? { nick: msg.nick } : {}),
      ...(replyToId ? { replyToId } : {}),
      ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded! } : {}),
      ...(msg.file
        ? { file: { id: msg.file.id, name: msg.file.name, size: msg.file.size, mime: msg.file.mime } }
        : {}),
    };
  }

  private storedGroupPayload(msg: StoredMessage, editSeq: number): { [key: string]: JsonValue } {
    return {
      id: msg.id,
      from: msg.sender,
      text: msg.text,
      timestamp: Math.max(0, Math.floor(msg.timestamp)),
      ...(editSeq > 0 ? { edits: editSeq } : {}),
      ...(msg.member ? { member: msg.member } : {}),
      ...(msg.nick ? { nick: msg.nick } : {}),
      ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded! } : {}),
      ...(msg.mentioned
        ? { mentioned: true, ...(msg.mentionedByEdit ? { mentionedByEdit: true } : {}) }
        : editSeq > 0
          ? { mentioned: false }
          : {}),
    };
  }

  private captureStateDeltas(state: EngineState, persistEach: boolean): boolean {
    let changed = false;
    const ownId = this.signer ? deviceKeyZ32(this.signer.publicKey) : "";
    const seenChats = new Set<string>();

    for (const link of state.links) {
      seenChats.add(link.id);
      const itemId = safeCompanionItemId(`contact:${link.id}`);
      const chatScope = `chat:${link.id}`;
      const wasDropped =
        Boolean(isCompanionScope(chatScope) && this.engine?.isScopeDropped(chatScope)) ||
        Boolean(this.engine?.hasTombstone("contacts", itemId));
      const shape = this.contactShapeOf(link);
      const prev = this.contactShapes.get(link.id);
      if (wasDropped && prev !== undefined && !this.engine?.getItem("contacts", itemId)) continue;
      if (isCompanionScope(chatScope) && this.engine?.undropScope(chatScope)) {
        for (const linkState of this.links.values()) {
          this.sendStartSync(linkState, [chatScope]);
        }
      }
      if (prev !== shape || wasDropped) {
        const cur = !wasDropped ? this.engine?.getItem("contacts", itemId) : undefined;
        const holdForRemoteContact = Boolean(!prev && !wasDropped && cur && !cur.deleted && cur.authorDevice !== ownId);
        if (holdForRemoteContact) {
          this.contactShapes.set(link.id, shape);
        } else {
          const wasVerified = prev?.endsWith("|1") ?? false;
          this.contactShapes.set(link.id, shape);
          const identical =
            !prev &&
            !wasDropped &&
            cur !== undefined &&
            cur.payload.peer === (link.peerPubKeyZ32 || null) &&
            cur.payload.label === (link.label ?? null) &&
            cur.payload.peerName === (link.peerNick ?? null) &&
            cur.payload.verified === Boolean(link.peerVerified);
          if (!identical) {
            const kind = Boolean(link.peerVerified) && !wasVerified ? "contact.verify" : "contact.upsert";
            if (
              this.appendSafe(
                {
                  scope: "contacts",
                  itemId,
                  revision: this.nextRevision("contacts", itemId),
                  kind,
                  timestamp: this.now(),
                  payload: {
                    chat: link.id,
                    peer: link.peerPubKeyZ32 || null,
                    label: link.label ?? null,
                    peerName: link.peerNick ?? null,
                    verified: Boolean(link.peerVerified),
                  },
                },
                persistEach,
              )
            ) {
              changed = true;
            }
          }
        }
      }

      if (link.pin !== undefined) {
        const scope = `chat:${link.id}`;
        if (isCompanionScope(scope)) {
          const fullChatPin: Partial<StoredPin> & PinView = this.host.chatPin?.(link.id) ?? link.pin;
          const removed = !fullChatPin.id;
          const pinShape = `${fullChatPin.id}|${removed ? 1 : 0}`;
          if (this.chatPinShapes.get(link.id) !== pinShape) {
            this.chatPinShapes.set(link.id, pinShape);
            const curPin = this.engine?.getItem(scope, "pin");
            const skipUnpinned = removed && !curPin;
            const samePin = !removed && curPin && curPin.payload.ref === fullChatPin.id;
            if (!skipUnpinned && !samePin) {
              if (
                this.appendSafe(
                  {
                    scope,
                    itemId: "pin",
                    revision: this.nextRevision(scope, "pin"),
                    kind: "chat.pin",
                    timestamp: Math.max(0, Math.floor(fullChatPin.at || this.now())),
                    deleted: removed,
                    payload: {
                      messageId: fullChatPin.messageId ?? null,
                      ref: fullChatPin.id || null,
                      by: fullChatPin.by ?? null,
                      ...(typeof fullChatPin.n === "number" ? { n: fullChatPin.n } : {}),
                    },
                  },
                  persistEach,
                )
              ) {
                changed = true;
              }
            }
          }
        }
      }
    }

    for (const oldChat of [...this.contactShapes.keys()]) {
      if (seenChats.has(oldChat)) continue;
      this.contactShapes.delete(oldChat);
      const chatScope = `chat:${oldChat}`;
      if (isCompanionScope(chatScope) && this.purgeScope(chatScope)) {
        changed = true;
      }
      const itemId = safeCompanionItemId(`contact:${oldChat}`);
      if (
        this.appendSafe(
          {
            scope: "contacts",
            itemId,
            revision: this.nextRevision("contacts", itemId),
            kind: "contact.remove",
            timestamp: this.now(),
            deleted: true,
            payload: { chat: oldChat },
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    const seenGroups = new Set<string>();
    for (const group of state.groups) {
      seenGroups.add(group.id);
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope)) continue;
      const groupRefId = safeCompanionItemId(`group:${group.id}`);
      const wasDropped = Boolean(this.engine?.isScopeDropped(scope) || this.engine?.hasTombstone("contacts", groupRefId));
      const shape = this.groupShapeOf(group);
      const prevGroup = this.groupShapes.get(group.id);
      if (wasDropped && prevGroup !== undefined && !this.engine?.getItem("contacts", groupRefId)) continue;
      if (prevGroup === shape && !wasDropped) continue;
      this.groupShapes.set(group.id, shape);
      if (wasDropped) {
        if (this.engine?.undropScope(scope)) {
          for (const linkState of this.links.values()) {
            this.sendStartSync(linkState, [scope]);
          }
        }
        if (!this.engine?.getItem("contacts", groupRefId)) {
          if (
            this.appendSafe(
              {
                scope: "contacts",
                itemId: groupRefId,
                revision: this.nextRevision("contacts", groupRefId),
                kind: "contact.upsert",
                timestamp: this.now(),
                payload: { group: group.id, name: group.name ?? null },
              },
              persistEach,
            )
          ) {
            changed = true;
          }
        }
      }
      const existing = this.engine?.getItem(scope, "meta");
      if (
        existing &&
        existing.payload.name === (group.name ?? null) &&
        existing.payload.status === (group.status ?? null) &&
        existing.payload.memberCount === group.members.length
      ) {
        continue;
      }
      if (
        this.appendSafe(
          {
            scope,
            itemId: "meta",
            revision: this.nextRevision(scope, "meta"),
            kind: "group.meta",
            timestamp: this.now(),
            payload: {
              id: group.id,
              name: group.name ?? null,
              profile: group.profile ?? "community",
              status: group.status ?? null,
              memberCount: group.members.length,
            },
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    for (const group of state.groups) {
      if (group.pin === undefined) continue;
      const scope = `group:${group.id}`;
      const groupRefId = safeCompanionItemId(`group:${group.id}`);
      if (!isCompanionScope(scope) || this.engine?.isScopeDropped(scope) || this.engine?.hasTombstone("contacts", groupRefId)) {
        continue;
      }
      const fullPin: Partial<StoredPin> & PinView = this.host.groupPin?.(group.id) ?? group.pin;
      const removed = !fullPin.id;
      const pinShape = `${fullPin.id}|${removed ? 1 : 0}|${fullPin.n ?? ""}|${fullPin.sig ?? ""}`;
      const curPin = this.engine?.getItem(scope, "pin");
      if (this.groupPinShapes.get(group.id) === pinShape && !(removed && curPin)) continue;
      this.groupPinShapes.set(group.id, pinShape);
      const skipUnpinned = removed && !curPin;
      const samePin =
        !removed &&
        curPin !== undefined &&
        curPin.payload.ref === fullPin.id &&
        (fullPin.n === undefined || curPin.payload.n === fullPin.n) &&
        (fullPin.sig === undefined || curPin.payload.sig === fullPin.sig);
      if (!skipUnpinned && !samePin) {
        if (
          this.appendSafe(
            {
              scope,
              itemId: "pin",
              revision: this.nextRevision(scope, "pin"),
              kind: "group.meta",
              timestamp: Math.max(1, Math.floor(fullPin.at || this.now()), curPin?.timestamp ?? 0),
              deleted: removed,
              payload: {
                messageId: fullPin.messageId ?? null,
                ref: fullPin.id || null,
                by: fullPin.by ?? null,
                ...(typeof fullPin.n === "number" ? { n: fullPin.n } : {}),
                ...(typeof fullPin.k === "string" ? { k: fullPin.k } : {}),
                ...(typeof fullPin.sig === "string" ? { sig: fullPin.sig } : {}),
              },
            },
            persistEach,
          )
        ) {
          changed = true;
        }
      }
    }

    for (const oldGroup of [...this.groupShapes.keys()]) {
      if (seenGroups.has(oldGroup)) continue;
      this.groupShapes.delete(oldGroup);
      const groupScope = `group:${oldGroup}`;
      if (isCompanionScope(groupScope) && this.purgeScope(groupScope)) {
        changed = true;
      }
      const groupRefId = safeCompanionItemId(`group:${oldGroup}`);
      if (
        this.appendSafe(
          {
            scope: "contacts",
            itemId: groupRefId,
            revision: this.nextRevision("contacts", groupRefId),
            kind: "contact.remove",
            timestamp: this.now(),
            deleted: true,
            payload: { group: oldGroup },
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    const settings = state.settings;
    for (const key of OUTBOUND_SAFE_SETTING_KEYS) {
      const rawVal = settings[key];
      if (rawVal === undefined) continue;
      const serialized = JSON.stringify(rawVal);
      if (this.settingShapes.get(key) === serialized) continue;
      this.settingShapes.set(key, serialized);
      const existing = this.engine?.getItem("settings", key);
      if (existing && JSON.stringify(existing.payload.value) === serialized) continue;
      if (
        this.appendSafe(
          {
            scope: "settings",
            itemId: key,
            revision: this.nextRevision("settings", key),
            kind: "setting.set",
            timestamp: this.now(),
            payload: { key, value: rawVal as JsonValue },
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    return changed;
  }

  private contactShapeOf(link: LinkView): string {
    return `${link.peerPubKeyZ32 ?? ""}|${link.label ?? ""}|${link.peerNick ?? ""}|${link.peerVerified ? 1 : 0}`;
  }

  private groupShapeOf(group: GroupView): string {
    return `${group.name ?? ""}|${group.status ?? ""}|${group.members.length}`;
  }

  private appendSafe(input: CompanionDeltaInput, persist = true): boolean {
    if (this.loadError || !this.enabled || !this.engine) return false;
    const res = this.engine.appendDelta(input);
    if (!res.ok) return false;
    if (persist) {
      this.scheduleSave();
      this.pushToConnectedPeers([input.scope]);
    }
    return true;
  }
}
