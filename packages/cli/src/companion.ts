import { existsSync, readFileSync } from "node:fs";
import { chmod, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
  RelayTransport,
  bytesEqual,
  checkCompanionActionPolicy,
  createIdentity,
  deviceKeyZ32,
  deviceLinkPairing,
  fromBase64Url,
  fromZ32,
  isCompanionScope,
  isZ32Key,
  newDeviceSetSecret,
  randomBytes,
  readForwarded,
  seedSigner,
  toBase64Url,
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
  type DeviceFrame,
  type JsonValue,
  type NativeEndpoint,
  type PkarrTransport,
  type Signer,
} from "@ghostly/core";
import type { EngineState, GroupView, LinkView, PinView, Settings, StoredMessage, StoredPin } from "@ghostly/browser/shared/types";
import { bool, callGone, given, list, num, onlyKeys, optStr, type Method } from "./apiKit";
import { CliError, shownValue } from "./errors";
import type { EventHub, GhostlyEvent } from "./events";
import type { Runtime } from "./runtime/engine";

const COMPANION_FILE = "companion.json";
const DEFAULT_SAVE_DEBOUNCE_MS = 250;
const SEED_PAGE_LIMIT = 50;
/** Bounded below GhostLink's 60 KiB control frame ceiling once base64url-encoded inside `companion-frame`. */
const LINK_MAX_BATCH_BYTES = 32_768;
const LINK_MAX_BATCH_ITEMS = 64;
const DEFAULT_SYNC_TIMEOUT_S = 15;
const ITEM_ID_SAFE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_SECRET_64 = /^[0-9a-fA-F]{64}$/;
const B64_KEY_43 = /^[A-Za-z0-9_-]{43}$/;
const WALLET_PREFIX = /^(?:wallet|wallets|payment|payments|cashu|lightning|breez|spark|ark|bark|fedimint|bdk|bitcoind|lnd|cln|nwc|usdt|mainnet)(?:$|:|\.|_|-)/i;

/** Non-secret, non-wallet profile settings safe to converge over `companion-sync/1`. */
const SAFE_SETTING_KEYS = [
  "nick",
  "shareProfile",
  "publicProfiles",
  "online",
  "sendTyping",
  "autoDownloads",
  "serveFiles",
] as const satisfies readonly (keyof Settings)[];

interface PersistedPeerDevice {
  key: string;
  role: CompanionRole;
  name?: string;
}

interface PersistedCompanionState {
  version: typeof COMPANION_SYNC_VERSION;
  enabled: boolean;
  role: CompanionRole;
  deviceSeed: string;
  deviceSetSecret: string;
  devices: PersistedPeerDevice[];
  revoked: string[];
  revisions: Record<string, number>;
  snapshot: CompanionEngineSnapshot;
}

interface PeerLinkState {
  deviceId: string;
  entry: CompanionDeviceEntry;
  link: GhostLink;
  endpoints: NativeEndpoint[];
  agreed: boolean;
  handshakeTranscript?: string;
  pending?: CompanionPendingInitiator;
  session?: CompanionSyncSession;
  syncEpoch: number;
  helloSyncEpoch: number;
  forceSyncEvent: boolean;
  stopped: boolean;
}

function wireScopesFor(scopes?: readonly CompanionScope[]): CompanionScope[] | undefined {
  if (!scopes) return undefined;
  const needsContacts = !scopes.includes("contacts") && scopes.some((s) => s.startsWith("chat:") || s.startsWith("group:"));
  return needsContacts ? ["contacts", ...scopes] : [...scopes];
}

export interface CompanionHostEngine {
  getState(): EngineState;
  getSettings(): Settings;
  messagePage(params: { linkId: string; limit: number; before?: string | number }): Promise<{ messages: readonly StoredMessage[]; more: boolean }>;
  getMessage?(linkId: string, id: string): Promise<StoredMessage | undefined>;
  groups?: { pinShown(groupId: string): StoredPin | undefined };
}

export interface CompanionHost {
  engine: CompanionHostEngine;
  hub: EventHub;
  runtime: Pick<Runtime, "webrtc" | "transport" | "createHyperEndpoint">;
  profileDir: string;
  /** True when hosted by a long-running daemon (`mode === "daemon"`). */
  live: boolean;
  now?: () => number;
  saveDebounceMs?: number;
}

export interface CompanionDeviceStatus {
  deviceId: string;
  key: string;
  role: CompanionRole;
  name: string | null;
  connected: boolean;
  peerCursors: Record<string, number>;
  ackedCursors: Record<string, number>;
  pendingDeltas: number;
}

export interface CompanionStatusView {
  enabled: boolean;
  running: boolean;
  error?: string;
  errorDetail?: string;
  role: CompanionRole;
  deviceId: string | null;
  deviceKey: string | null;
  deviceSetSecret: string | null;
  scopes: Record<string, number>;
  scopeCounts: Record<string, number>;
  bufferedDeltas: number;
  devices: CompanionDeviceStatus[];
}

async function writeOwnerOnlyTextAsync(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, content, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(tmp, 0o600);
  await rename(tmp, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

function safeItemId(raw: string): string {
  if (ITEM_ID_SAFE.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, "_");
  if (cleaned.length >= 1 && cleaned.length <= 80 && ITEM_ID_SAFE.test(cleaned)) {
    return `${cleaned}:${toBase64Url(sha256(utf8Encode(raw))).slice(0, 22)}`;
  }
  return `h:${toBase64Url(sha256(utf8Encode(raw)))}`;
}

function decodeSecret32(raw: string, label: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) throw new CliError("bad_request", `${label} is empty: expected a 32-byte base64url or hex secret`);
  if (HEX_SECRET_64.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (B64_KEY_43.test(trimmed)) {
    try {
      const bytes = fromBase64Url(trimmed);
      if (bytes.length === 32) return bytes;
    } catch { /* handled below */ }
  }
  throw new CliError("bad_request", `${label} must be 32 bytes encoded as 43-char base64url or 64-char hex`);
}

function validZ32Key(value: string): boolean {
  return isZ32Key(value);
}

function decodeDevicePublicKey(raw: string, label: string): Uint8Array {
  const trimmed = raw.trim();
  if (validZ32Key(trimmed)) return fromZ32(trimmed);
  if (B64_KEY_43.test(trimmed)) {
    try {
      const bytes = fromBase64Url(trimmed);
      if (bytes.length === 32) return bytes;
    } catch { /* handled below */ }
  }
  throw new CliError("bad_request", `${label} takes a 52-char z-base-32 deviceId or 43-char base64url Ed25519 key, not ${shownValue(raw)}`);
}

/**
 * Parses `--device` specs: `<key>`, `<key>:<name>`, or `<role>:<key>[:<name>]` where `<role>` is `client` or `companion`.
 */
export function parseCompanionDeviceSpec(spec: string, defaultRole: CompanionRole): { key: Uint8Array; role: CompanionRole; name?: string } {
  const trimmed = spec.trim();
  if (!trimmed) throw new CliError("usage", "--device takes <key>[:<name>], not an empty value");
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
  if (colon !== -1 && !namePart) throw new CliError("usage", "--device <key>:<name> needs a non-empty device name after ':'");
  if (namePart && namePart.length > 64) throw new CliError("usage", `--device name takes at most 64 characters, not ${namePart.length}`);
  const key = decodeDevicePublicKey(keyPart, "--device");
  return { key, role, ...(namePart ? { name: namePart } : {}) };
}

function companionErrorToCli(code: string, detail?: string): CliError {
  if (
    code === "corrupt" ||
    code === "unsupportedVersion" ||
    code === "walletMainnetForbidden" ||
    code === "secretMaterialForbidden" ||
    code === "singleWriterProtected" ||
    code === "deviceRevoked"
  ) {
    return new CliError("refused", detail ?? `Companion sync refused (${code})`, { reason: code });
  }
  return new CliError("bad_request", detail ?? `Invalid companion sync request (${code})`, { reason: code });
}

/**
 * Headless CLI Companion Peer runtime (`companion-sync/1`, WISP 07).
 * Persists device identity, enrolled sibling roster, monotonic delta logs, and per-peer cursors in `<profile>/companion.json`
 * (`0o600`), captures live chat/group/contact/setting deltas (never Mainnet wallets or secrets), and synchronizes over
 * mutually authenticated `CompanionChannel` links.
 */
export class CompanionManager {
  private readonly path: string;
  private readonly now: () => number;
  private readonly saveDebounceMs: number;
  private initialized = false;
  private enabled = false;
  private loadError: { code: string; message: string } | null = null;
  private role: CompanionRole = "companion";
  private signer: Signer | null = null;
  private roster: CompanionRoster | null = null;
  private engine: CompanionSyncEngine | null = null;
  private peers: PersistedPeerDevice[] = [];
  private revokedIds = new Set<string>();
  private revisions = new Map<string, number>();
  private readonly links = new Map<string, PeerLinkState>();
  private readonly syncWaiters = new Set<() => void>();
  private readonly unsubscribes: (() => void)[] = [];
  private contactShapes = new Map<string, string>();
  /** Each chat view's shape as `captureStateDeltas` last walked it. */
  private readonly linkShapes = new WeakMap<LinkView, string>();
  private groupShapes = new Map<string, string>();
  private groupPinShapes = new Map<string, string>();
  private chatPinShapes = new Map<string, string>();
  private settingShapes = new Map<string, string>();
  private fallbackTransport: PkarrTransport | null = null;
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private writesCompleted = 0;
  private closed = false;

  constructor(private readonly host: CompanionHost) {
    this.path = join(host.profileDir, COMPANION_FILE);
    this.now = host.now ?? Date.now;
    this.saveDebounceMs = Math.max(0, host.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS);
    this.loadFromDisk();
    this.attachHubListeners();
  }

  /** Number of coalesced store writes completed on disk since this manager started. */
  get diskWriteCount(): number {
    return this.writesCompleted;
  }

  private attachHubListeners(): void {
    this.unsubscribes.push(
      this.host.hub.onEvent((event) => this.onGhostlyEvent(event)),
      this.host.hub.onState((state) => this.onEngineState(state)),
    );
  }

  /** Reconciles stored scopes with the profile store and starts live P2P device links in daemon mode. */
  async startLive(): Promise<void> {
    if (!this.host.live || this.loadError || !this.initialized) return;
    this.seedDroppedShapesFromState(this.host.engine.getState());
    this.seedSiblingRecordShapes(this.host.engine.getState());
    if (this.enabled) {
      await this.seedFromCurrentEngine();
    } else {
      await this.reconcileStoredScopes(this.host.engine.getState());
    }
    if (this.dirty) await this.flush();
    if (!this.enabled || this.closed) return;
    this.reconcilePeerLinks();
  }

  /**
   * Records current shapes for pre-existing links and groups whose companion scopes are already dropped or tombstoned,
   * so daemon restarts or sync/close passes do not treat remotely purged scopes as newly re-added locally.
   */
  private seedDroppedShapesFromState(state: EngineState): void {
    if (!this.engine) return;
    for (const link of state.links) {
      if (this.contactShapes.has(link.id)) continue;
      const chatScope = `chat:${link.id}`;
      const itemId = safeItemId(`contact:${link.id}`);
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
      const groupRefId = safeItemId(`group:${group.id}`);
      if (
        (isCompanionScope(groupScope) && this.engine.isScopeDropped(groupScope)) ||
        this.engine.hasTombstone("contacts", groupRefId)
      ) {
        this.groupShapes.set(group.id, this.groupShapeOf(group));
      }
    }
  }

  /**
   * Records as already captured what a sibling's newer record holds over: this device's contacts, group meta and safe
   * settings it has not taken in. The CLI never applies a sibling's contact, group or setting change to its own engine,
   * so after a start these always differ from the stored record, and writing them again would put this device's older
   * value back over the sibling's newer one on every device. Settings this device wrote last are known by their value,
   * so a change made while nothing captured still goes out. Only fills what is not known yet.
   */
  private seedSiblingRecordShapes(state: EngineState): void {
    if (!this.engine || !this.signer) return;
    const ownId = deviceKeyZ32(this.signer.publicKey);
    for (const link of state.links) {
      if (this.contactShapes.has(link.id)) continue;
      const item = this.engine.getItem("contacts", safeItemId(`contact:${link.id}`));
      if (item && !item.deleted && item.authorDevice !== ownId) this.contactShapes.set(link.id, this.contactShapeOf(link));
    }
    for (const group of state.groups) {
      if (this.groupShapes.has(group.id)) continue;
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope)) continue;
      const meta = this.engine.getItem(scope, "meta");
      if (meta && !meta.deleted && meta.authorDevice !== ownId) this.groupShapes.set(group.id, this.groupShapeOf(group));
    }
    for (const key of SAFE_SETTING_KEYS) {
      if (this.settingShapes.has(key)) continue;
      const item = this.engine.getItem("settings", key);
      if (!item || item.deleted) continue;
      if (item.authorDevice === ownId) {
        this.settingShapes.set(key, JSON.stringify(item.payload.value));
      } else if (state.settings[key] !== undefined) {
        this.settingShapes.set(key, JSON.stringify(state.settings[key]));
      }
    }
  }

  private failLoad(code: string, message: string): void {
    this.loadError = { code, message };
    this.enabled = false;
    this.initialized = false;
  }

  private throwIfLoadFailed(): void {
    if (!this.loadError) return;
    throw companionErrorToCli(
      this.loadError.code,
      `${this.loadError.message} (move or remove ${this.path} to reset)`,
    );
  }

  private loadFromDisk(): void {
    if (!existsSync(this.path)) return;
    let rawText: string;
    try {
      rawText = readFileSync(this.path, "utf8");
    } catch (error) {
      this.failLoad("corrupt", `Cannot read companion store at ${this.path}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    let parsed: PersistedCompanionState;
    try {
      parsed = JSON.parse(rawText) as PersistedCompanionState;
    } catch {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid JSON`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: expected JSON object`);
      return;
    }
    if (parsed.version !== COMPANION_SYNC_VERSION) {
      this.failLoad("unsupportedVersion", `Unsupported companion store version in ${this.path}`);
      return;
    }
    if (parsed.role !== "companion" && parsed.role !== "client") {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid role`);
      return;
    }
    if (typeof parsed.deviceSeed !== "string" || typeof parsed.deviceSetSecret !== "string") {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: missing device credentials`);
      return;
    }
    let seed: Uint8Array;
    let secret: Uint8Array;
    try {
      seed = decodeSecret32(parsed.deviceSeed, "companion.deviceSeed");
      secret = decodeSecret32(parsed.deviceSetSecret, "companion.deviceSetSecret");
    } catch {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid device credentials`);
      return;
    }
    const signer = seedSigner(Uint8Array.from(seed));
    seed.fill(0);
    const ownId = deviceKeyZ32(signer.publicKey);
    if (parsed.devices !== undefined && !Array.isArray(parsed.devices)) {
      secret.fill(0);
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid devices list`);
      return;
    }
    const peers: PersistedPeerDevice[] = [];
    for (const raw of parsed.devices ?? []) {
      if (
        !raw ||
        typeof raw !== "object" ||
        (raw.role !== "client" && raw.role !== "companion") ||
        typeof raw.key !== "string" ||
        !B64_KEY_43.test(raw.key)
      ) {
        secret.fill(0);
        this.failLoad("corrupt", `Corrupt companion store at ${this.path}: malformed device entry`);
        return;
      }
      try {
        const pub = fromBase64Url(raw.key);
        if (pub.length !== 32) {
          secret.fill(0);
          this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid device key length`);
          return;
        }
        if (deviceKeyZ32(pub) === ownId) continue;
        peers.push({ key: raw.key, role: raw.role, ...(typeof raw.name === "string" && raw.name ? { name: raw.name } : {}) });
      } catch {
        secret.fill(0);
        this.failLoad("corrupt", `Corrupt companion store at ${this.path}: undecodable device key`);
        return;
      }
    }
    const rosterEntries: CompanionDeviceEntry[] = [
      { key: signer.publicKey, role: parsed.role },
      ...peers.slice(0, COMPANION_SYNC_LIMITS.maxDevices - 1).map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];
    const roster = new CompanionRoster(secret, rosterEntries);
    secret.fill(0);
    const revoked = new Set<string>();
    if (parsed.revoked !== undefined && !Array.isArray(parsed.revoked)) {
      this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid revoked list`);
      return;
    }
    for (const id of parsed.revoked ?? []) {
      if (typeof id !== "string" || !validZ32Key(id)) {
        this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid revoked device id`);
        return;
      }
      if (id !== ownId) {
        revoked.add(id);
        roster.revokeDevice(id);
      }
    }
    const engine = new CompanionSyncEngine({
      deviceKey: signer.publicKey,
      role: parsed.role,
      roster,
      defaultMaxBatchBytes: LINK_MAX_BATCH_BYTES,
      defaultMaxBatchItems: LINK_MAX_BATCH_ITEMS,
    });
    if (parsed.snapshot !== undefined) {
      const restored = engine.restoreSnapshot(parsed.snapshot);
      if (!restored.ok) {
        // Keep the profile host usable while refusing unsafe or tampered companion state.
        this.failLoad(
          restored.error,
          restored.detail
            ? `Companion store at ${this.path} failed safety check (${restored.error}): ${restored.detail}`
            : `Companion store at ${this.path} failed safety check (${restored.error})`,
        );
        return;
      }
    }
    this.revisions.clear();
    if (parsed.revisions !== undefined) {
      if (!parsed.revisions || typeof parsed.revisions !== "object" || Array.isArray(parsed.revisions)) {
        this.failLoad("corrupt", `Corrupt companion store at ${this.path}: invalid revisions map`);
        return;
      }
      for (const [k, v] of Object.entries(parsed.revisions)) {
        if (Number.isSafeInteger(v) && v >= 1) this.revisions.set(k, v);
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
    for (const scope of engine.listScopes()) {
      if (!scope.startsWith("group:")) continue;
      const meta = engine.getItem(scope, "meta");
      if (meta && meta.authorDevice === ownId) {
        const name = typeof meta.payload.name === "string" ? meta.payload.name : "";
        const status = typeof meta.payload.status === "string" ? meta.payload.status : "";
        const memberCount = typeof meta.payload.memberCount === "number" ? meta.payload.memberCount : 0;
        this.groupShapes.set(scope.slice(6), `${name}|${status}|${memberCount}`);
      }
    }
    this.signer = signer;
    this.role = parsed.role;
    this.peers = peers.filter((p) => !revoked.has(deviceKeyZ32(fromBase64Url(p.key)))).slice(0, COMPANION_SYNC_LIMITS.maxDevices - 1);
    this.revokedIds = revoked;
    this.roster = roster;
    this.engine = engine;
    this.enabled = parsed.enabled === true;
    this.initialized = true;
    this.loadError = null;
    // Keep deviceSeed for future saves without exposing it outside this module.
    this.deviceSeedB64 = parsed.deviceSeed.trim();
    this.seedDroppedShapesFromState(this.host.engine.getState());
    this.seedSiblingRecordShapes(this.host.engine.getState());
  }

  private deviceSeedB64: string | null = null;

  private ensureInitialized(role?: CompanionRole, initialSecret?: Uint8Array): void {
    this.throwIfLoadFailed();
    if (this.initialized && this.signer && this.roster && this.engine && this.deviceSeedB64) return;
    const seed = randomBytes(32);
    this.deviceSeedB64 = toBase64Url(seed);
    this.signer = seedSigner(seed);
    this.role = role ?? "companion";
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

  private buildPersistedPayload(): PersistedCompanionState | null {
    if (this.loadError || !this.initialized || !this.roster || !this.engine || !this.deviceSeedB64) return null;
    const secretBytes = this.roster.deviceSetSecret;
    const secretB64 = toBase64Url(secretBytes);
    secretBytes.fill(0);
    const revisions: Record<string, number> = {};
    for (const [k, v] of [...this.revisions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) revisions[k] = v;
    return {
      version: COMPANION_SYNC_VERSION,
      enabled: this.enabled,
      role: this.role,
      deviceSeed: this.deviceSeedB64,
      deviceSetSecret: secretB64,
      devices: this.peers.map((p) => ({ key: p.key, role: p.role, ...(p.name ? { name: p.name } : {}) })),
      revoked: [...this.revokedIds].sort(),
      revisions,
      snapshot: this.engine.exportSnapshot(),
    };
  }

  private scheduleSave(): void {
    if (this.loadError || !this.initialized || !this.roster || !this.engine || !this.deviceSeedB64) return;
    this.dirty = true;
    if (this.closed || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, this.saveDebounceMs);
    this.saveTimer.unref?.();
  }

  /** Flushes any coalesced dirty state to `<profile>/companion.json` (`0o600`), serialized across concurrent callers. */
  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        while (this.dirty) {
          this.dirty = false;
          const payload = this.buildPersistedPayload();
          if (!payload) return;
          const content = JSON.stringify(payload) + "\n";
          await writeOwnerOnlyTextAsync(this.path, content);
          this.writesCompleted++;
        }
      });
    await this.writeChain;
  }

  private get ownDeviceId(): string | null {
    return this.signer ? deviceKeyZ32(this.signer.publicKey) : null;
  }

  private bufferedDeltaCount(): number {
    return this.engine ? this.engine.getBufferedLogCount() : 0;
  }

  private scopeCounts(): Record<string, number> {
    return this.engine ? this.engine.getLiveItemCounts() : {};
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
        scopes: {},
        scopeCounts: {},
        bufferedDeltas: 0,
        devices: [],
      };
    }
    const secretBytes = this.roster.deviceSetSecret;
    const secretShown = options.showSecret ? toBase64Url(secretBytes) : "<hidden>";
    secretBytes.fill(0);
    const devices: CompanionDeviceStatus[] = this.peers.map((peer) => {
      const peerPub = fromBase64Url(peer.key);
      const deviceId = deviceKeyZ32(peerPub);
      const linkState = this.links.get(deviceId);
      const connected = Boolean(linkState?.session && !linkState.session.channel.isClosed);
      return {
        deviceId,
        key: peer.key,
        role: peer.role,
        name: peer.name ?? null,
        connected,
        peerCursors: this.engine!.getPeerCursors(deviceId),
        ackedCursors: this.engine!.getAckedCursors(deviceId),
        pendingDeltas: this.engine!.getPendingCountForPeer(deviceId),
      };
    });
    return {
      enabled: this.enabled,
      running: this.host.live && this.enabled,
      role: this.role,
      deviceId: deviceKeyZ32(this.signer.publicKey),
      deviceKey: toBase64Url(this.signer.publicKey),
      deviceSetSecret: secretShown,
      scopes: this.engine.getLocalHeadCursors(),
      scopeCounts: this.scopeCounts(),
      bufferedDeltas: this.bufferedDeltaCount(),
      devices,
    };
  }

  /** Enforces WISP 07 policy and appends a validated delta directly, scheduling a debounced `0o600` disk write. */
  recordDelta(input: CompanionDeltaInput, action: CompanionActionCheckInput = { kind: "sync.catchup" }): CompanionResult<CompanionDeltaRecord> {
    const policy = checkCompanionActionPolicy(action);
    if (!policy.ok) return policy;
    if (this.loadError) {
      return { ok: false, error: "invalidPayload", detail: this.loadError.message };
    }
    this.ensureInitialized();
    const res = this.engine!.appendDelta(input);
    if (!res.ok) return res;
    const revKey = `${input.scope}\0${input.itemId}`;
    const prev = this.revisions.get(revKey) ?? 0;
    if (input.revision > prev) this.revisions.set(revKey, input.revision);
    this.scheduleSave();
    this.pushToConnectedPeers([input.scope]);
    return res;
  }

  private nextRevision(scope: CompanionScope, itemId: string, minRevision = 1): number {
    const key = `${scope}\0${itemId}`;
    const current = this.engine?.getItemRevision(scope, itemId) ?? 0;
    const prev = Math.max(this.revisions.get(key) ?? 0, current);
    const next = Math.max(prev + 1, minRevision);
    this.revisions.set(key, next);
    return next;
  }

  async enable(options: {
    role?: CompanionRole;
    deviceSetSecret?: string;
    devices?: readonly string[];
    revoke?: readonly string[];
    showSecret?: boolean;
  } = {}): Promise<CompanionStatusView> {
    const nextSecret = options.deviceSetSecret !== undefined ? decodeSecret32(options.deviceSetSecret, "deviceSetSecret") : undefined;
    this.ensureInitialized(options.role, nextSecret);
    const signer = this.signer!;
    const roster = this.roster!;
    const ownId = deviceKeyZ32(signer.publicKey);
    const nextRole = options.role ?? this.role;
    const defaultPeerRole: CompanionRole = nextRole === "companion" ? "client" : "companion";

    const peerById = new Map<string, PersistedPeerDevice>();
    for (const p of this.peers) peerById.set(deviceKeyZ32(fromBase64Url(p.key)), { ...p });

    // Changed on a copy, kept only once every check below passed: a refused line revokes or re-enrolls nothing.
    const revokedIds = new Set(this.revokedIds);
    const newlyRevoked: string[] = [];
    for (const rawRevoke of options.revoke ?? []) {
      const targetId = this.resolvePeerTarget(rawRevoke, peerById, "--revoke");
      if (targetId === ownId) throw new CliError("bad_request", "Cannot revoke this profile's own companion device key");
      peerById.delete(targetId);
      revokedIds.add(targetId);
      newlyRevoked.push(targetId);
    }

    for (const spec of options.devices ?? []) {
      const parsed = parseCompanionDeviceSpec(spec, defaultPeerRole);
      if (bytesEqual(parsed.key, signer.publicKey)) {
        throw new CliError("bad_request", "Cannot enroll this profile's own companion device key");
      }
      const peerId = deviceKeyZ32(parsed.key);
      revokedIds.delete(peerId);
      peerById.set(peerId, {
        key: toBase64Url(parsed.key),
        role: parsed.role,
        ...(parsed.name ? { name: parsed.name } : {}),
      });
    }

    if (peerById.size + 1 > COMPANION_SYNC_LIMITS.maxDevices) {
      throw new CliError("refused", `A companion roster holds at most ${COMPANION_SYNC_LIMITS.maxDevices} devices including this peer`);
    }

    const updatedPeers = [...peerById.values()];
    const activeEntries: CompanionDeviceEntry[] = [
      { key: signer.publicKey, role: nextRole },
      ...updatedPeers.map((p) => ({
        key: fromBase64Url(p.key),
        role: p.role,
        ...(p.name ? { name: p.name } : {}),
      })),
    ];

    const currentSecret = roster.deviceSetSecret;
    const secretChanged = nextSecret !== undefined && !bytesEqual(nextSecret, currentSecret);
    currentSecret.fill(0);
    const secretToUse = nextSecret ?? roster.deviceSetSecret;
    const roleChanged = nextRole !== this.role;
    this.role = nextRole;
    this.peers = updatedPeers;
    this.revokedIds = revokedIds;
    roster.rotateDeviceSet(secretToUse, activeEntries);
    secretToUse.fill(0);
    for (const revId of this.revokedIds) roster.revokeDevice(revId);

    if (roleChanged) this.engine!.setRole(nextRole);

    for (const revId of newlyRevoked) {
      await this.closePeerLink(revId, false);
      const at = this.now();
      this.host.hub.emit("companion.revoked", `companion.revoked:${revId}:${at}`, {
        deviceId: ownId,
        peerDeviceId: revId,
      });
    }
    // An open link keeps the pairing it was built from: on a new secret, every link reopens on it.
    if (secretChanged) await this.closeAllPeerLinks(false);

    const wasEnabled = this.enabled;
    this.enabled = true;
    await this.seedFromCurrentEngine();
    this.scheduleSave();
    await this.flush();

    if (this.host.live) this.reconcilePeerLinks();

    if (!wasEnabled || options.devices?.length || nextSecret !== undefined) {
      const at = this.now();
      this.host.hub.emit("companion.enabled", `companion.enabled:${ownId}:${at}`, {
        deviceId: ownId,
        role: this.role,
        devices: this.peers.length,
      });
    }

    return this.status({ showSecret: options.showSecret });
  }

  async disable(): Promise<CompanionStatusView> {
    if (this.loadError || !this.initialized || !this.signer) return this.status();
    const wasEnabled = this.enabled;
    this.enabled = false;
    await this.closeAllPeerLinks(false);
    this.scheduleSave();
    await this.flush();
    if (wasEnabled) {
      const ownId = deviceKeyZ32(this.signer.publicKey);
      const at = this.now();
      this.host.hub.emit("companion.disabled", `companion.disabled:${ownId}:${at}`, {
        deviceId: ownId,
      });
    }
    return this.status();
  }

  async sync(options: { device?: string; scopes?: readonly string[]; timeoutSeconds?: number } = {}): Promise<Record<string, unknown>> {
    const validatedScopes: CompanionScope[] | undefined = options.scopes?.length ? [] : undefined;
    if (options.scopes) {
      for (const rawScope of options.scopes) {
        if (!isCompanionScope(rawScope)) {
          if (WALLET_PREFIX.test(rawScope)) {
            throw new CliError("refused", `Wallet and Mainnet state never syncs over companion-sync/1 (${shownValue(rawScope)})`, { reason: "walletMainnetForbidden" });
          }
          throw new CliError("bad_request", `Invalid companion scope ${shownValue(rawScope)}: expected chat:<id>, group:<id>, contacts or settings`, { reason: "invalidScope" });
        }
        validatedScopes!.push(rawScope);
      }
    }

    this.throwIfLoadFailed();

    if (!this.initialized || !this.signer || !this.engine || !this.roster) {
      return {
        enabled: false,
        role: this.role,
        deviceId: null,
        scopes: {},
        scopeCounts: {},
        bufferedDeltas: 0,
        syncedDevices: 0,
        devices: [],
        ...(validatedScopes ? { records: {} } : {}),
      };
    }

    if (!this.host.live || typeof this.host.engine.getMessage === "function") {
      if (this.enabled) {
        await this.seedFromCurrentEngine();
      } else {
        await this.reconcileStoredScopes(this.host.engine.getState());
      }
    }

    const peerMap = new Map(this.peers.map((p) => [deviceKeyZ32(fromBase64Url(p.key)), p]));
    let targetIds: string[];
    if (options.device !== undefined) {
      const resolved = this.resolvePeerTarget(options.device, peerMap, "<device>");
      if (this.revokedIds.has(resolved)) {
        throw new CliError("refused", `Device ${resolved} has been revoked`, { reason: "deviceRevoked" });
      }
      if (!peerMap.has(resolved)) {
        throw new CliError("not_found", `No enrolled companion device ${shownValue(options.device)} (ghostly companion status)`);
      }
      targetIds = [resolved];
    } else {
      targetIds = [...peerMap.keys()];
    }

    const timeoutMs = Math.max(1, options.timeoutSeconds ?? DEFAULT_SYNC_TIMEOUT_S) * 1000;
    const dialable = this.canDialNetwork();
    const temporaryLinks = !this.host.live && this.enabled && targetIds.length > 0 && dialable;

    const wireScopes = wireScopesFor(validatedScopes);

    if (this.enabled && targetIds.length > 0 && dialable && (this.host.live || temporaryLinks)) {
      this.reconcilePeerLinks();
      const startHelloEpochs = new Map<string, number>();
      for (const peerId of targetIds) {
        const linkState = this.links.get(peerId);
        startHelloEpochs.set(peerId, linkState?.helloSyncEpoch ?? 0);
        if (linkState) {
          linkState.forceSyncEvent = true;
          linkState.link.wake({ network: true });
          if (linkState.session && !linkState.session.channel.isClosed) {
            this.sendStartSync(linkState, wireScopes);
            this.sendPushUpdates(linkState, wireScopes);
          }
        }
      }

      const allConverged = () =>
        targetIds.every((peerId) => {
          const st = this.links.get(peerId);
          return Boolean(
            st?.session &&
            !st.session.channel.isClosed &&
            st.helloSyncEpoch > (startHelloEpochs.get(peerId) ?? 0) &&
            this.engine!.getPendingCountForPeer(peerId, wireScopes) === 0,
          );
        });

      let devices: {
        deviceId: string;
        key: string;
        role: CompanionRole;
        name: string | null;
        connected: boolean;
        synced: boolean;
        peerCursors: Record<string, number>;
        ackedCursors: Record<string, number>;
        pendingDeltas: number;
      }[];
      try {
        if (!allConverged()) {
          await this.waitUntil(allConverged, timeoutMs);
        }
        devices = targetIds.map((peerId) => {
          const peer = peerMap.get(peerId)!;
          const st = this.links.get(peerId);
          const pendingDeltas = this.engine!.getPendingCountForPeer(peerId, wireScopes);
          const synced = (st?.helloSyncEpoch ?? 0) > (startHelloEpochs.get(peerId) ?? 0) && pendingDeltas === 0;
          return {
            deviceId: peerId,
            key: peer.key,
            role: peer.role,
            name: peer.name ?? null,
            connected: !temporaryLinks && Boolean(st?.session && !st.session.channel.isClosed),
            synced,
            peerCursors: this.engine!.getPeerCursors(peerId),
            ackedCursors: this.engine!.getAckedCursors(peerId),
            pendingDeltas,
          };
        });
      } finally {
        if (temporaryLinks) await this.closeAllPeerLinks(false);
      }

      await this.flush();

      const records: Record<string, CompanionDeltaRecord[]> | undefined = validatedScopes
        ? Object.fromEntries(validatedScopes.map((sc) => [sc, this.engine!.getScopeSnapshot(sc)]))
        : undefined;

      return {
        enabled: this.enabled,
        role: this.role,
        deviceId: deviceKeyZ32(this.signer.publicKey),
        scopes: this.engine.getLocalHeadCursors(),
        scopeCounts: this.scopeCounts(),
        bufferedDeltas: this.bufferedDeltaCount(),
        syncedDevices: devices.filter((d) => d.synced).length,
        devices,
        ...(records ? { records } : {}),
      };
    }

    await this.flush();

    const devices = targetIds.map((peerId) => {
      const peer = peerMap.get(peerId)!;
      const st = this.links.get(peerId);
      const connected = Boolean(st?.session && !st.session.channel.isClosed);
      return {
        deviceId: peerId,
        key: peer.key,
        role: peer.role,
        name: peer.name ?? null,
        connected,
        synced: false,
        peerCursors: this.engine!.getPeerCursors(peerId),
        ackedCursors: this.engine!.getAckedCursors(peerId),
        pendingDeltas: this.engine!.getPendingCountForPeer(peerId, wireScopes),
      };
    });

    const records: Record<string, CompanionDeltaRecord[]> | undefined = validatedScopes
      ? Object.fromEntries(validatedScopes.map((sc) => [sc, this.engine!.getScopeSnapshot(sc)]))
      : undefined;

    return {
      enabled: this.enabled,
      role: this.role,
      deviceId: deviceKeyZ32(this.signer.publicKey),
      scopes: this.engine.getLocalHeadCursors(),
      scopeCounts: this.scopeCounts(),
      bufferedDeltas: this.bufferedDeltaCount(),
      syncedDevices: 0,
      devices,
      ...(records ? { records } : {}),
    };
  }

  private resolvePeerTarget(raw: string, peerMap: ReadonlyMap<string, PersistedPeerDevice>, label: string): string {
    const trimmed = raw.trim();
    if (!trimmed) throw new CliError("bad_request", "Device identifier cannot be empty");
    if (validZ32Key(trimmed)) return trimmed;
    if (B64_KEY_43.test(trimmed)) {
      try {
        const bytes = fromBase64Url(trimmed);
        if (bytes.length === 32) return deviceKeyZ32(bytes);
      } catch { /* fall through */ }
    }
    const byName = [...peerMap.entries()].filter(([, p]) => p.name && p.name.toLowerCase() === trimmed.toLowerCase());
    if (byName.length === 1) return byName[0][0];
    if (byName.length > 1) throw new CliError("bad_request", `More than one enrolled device is named ${shownValue(raw)}: use its deviceId`);
    // Neither a key nor an enrolled device's name (a typo of one, mostly). Before: "device takes a 52-char … key", a flag
    // nobody has, as bad_request.
    // Shaped like a key but not one (a mistyped or cut deviceId): say what a key looks like, not that it is not enrolled.
    if (/^[A-Za-z0-9_+/=-]{40,}$/.test(trimmed)) return deviceKeyZ32(decodeDevicePublicKey(trimmed, label));
    throw new CliError("not_found", `No enrolled companion device ${shownValue(raw)} (ghostly companion status)`);
  }

  private waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
    const gone = callGone();
    return new Promise<void>((resolve) => {
      if (predicate() || gone?.aborted) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        this.syncWaiters.delete(check);
        gone?.removeEventListener("abort", finish);
        resolve();
      };
      const check = () => {
        if (predicate()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.syncWaiters.add(check);
      gone?.addEventListener("abort", finish, { once: true });
    });
  }

  private notifySyncWaiters(): void {
    for (const waiter of [...this.syncWaiters]) waiter();
  }

  private canDialNetwork(): boolean {
    return Boolean(this.host.runtime.transport || this.host.runtime.createHyperEndpoint);
  }

  private pkarrTransport(): PkarrTransport {
    if (this.host.runtime.transport) return this.host.runtime.transport;
    this.fallbackTransport ??= new RelayTransport({ relays: this.host.engine.getSettings().relays });
    return this.fallbackTransport;
  }

  private reconcilePeerLinks(): void {
    if (this.closed || !this.enabled || !this.initialized || !this.signer || !this.roster) return;
    const wanted = new Map<string, CompanionDeviceEntry>();
    for (const peer of this.peers) {
      const key = fromBase64Url(peer.key);
      const id = deviceKeyZ32(key);
      if (this.revokedIds.has(id)) continue;
      wanted.set(id, { key, role: peer.role, ...(peer.name ? { name: peer.name } : {}) });
    }
    for (const existingId of [...this.links.keys()]) {
      if (!wanted.has(existingId)) void this.closePeerLink(existingId, true);
    }
    for (const [peerId, entry] of wanted) {
      if (!this.links.has(peerId)) this.openPeerLink(peerId, entry);
    }
  }

  private openPeerLink(peerId: string, entry: CompanionDeviceEntry): void {
    if (!this.signer || !this.roster) return;
    const signer = this.signer;
    const roster = this.roster;
    const d = roster.deviceSetSecret;
    const pairing = deviceLinkPairing(d, signer, entry.key);
    d.fill(0);
    const rtc = this.host.runtime.webrtc && typeof RTCPeerConnection !== "undefined";

    const state: PeerLinkState = {
      deviceId: peerId,
      entry,
      link: null as unknown as GhostLink,
      endpoints: [],
      agreed: false,
      syncEpoch: 0,
      helloSyncEpoch: 0,
      forceSyncEvent: false,
      stopped: false,
    };

    const link = new GhostLink({
      ...pairing,
      deviceCapabilities: [DEVICES_CAPABILITY, COMPANION_SYNC_CAPABILITY],
      rtcAvailable: rtc,
      native: { automatic: true },
      packetTransports: true,
      transport: this.pkarrTransport(),
      madeAt: this.now(),
      autoConnect: true,
      createPeerConnection: () => {
        if (!rtc || typeof RTCPeerConnection === "undefined") {
          throw new ReferenceError("RTCPeerConnection is not defined");
        }
        return new RTCPeerConnection(RTC_CONFIG);
      },
      localFetch: async () => {
        throw new Error("A companion link serves no local web app");
      },
      getServices: () => [{ id: "chat", type: "chat" }],
      getHostedHttpService: () => undefined,
      events: {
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
              const at = this.now();
              this.host.hub.emit("companion.disconnected", `companion.disconnected:${peerId}:${at}`, {
                deviceId: deviceKeyZ32(signer.publicKey),
                peerDeviceId: peerId,
              });
            }
          }
        },
        onDeviceFrame: (frame) => {
          void this.onPeerDeviceFrame(state, frame);
        },
      },
    });

    state.link = link;
    this.links.set(peerId, state);
    link.start();

    if (this.host.runtime.createHyperEndpoint) {
      void this.host.runtime.createHyperEndpoint(createIdentity().seedB64).then(
        async (endpoint) => {
          if (state.stopped || this.links.get(peerId) !== state) {
            await endpoint.close().catch(() => {});
            return;
          }
          state.endpoints.push(endpoint);
          link.registerEndpoint(endpoint);
        },
        () => { /* WebRTC or next retry still runs */ },
      );
    }
  }

  private async maybeInitiateHandshake(state: PeerLinkState): Promise<void> {
    if (state.stopped || !this.enabled || !this.signer || !this.roster) return;
    const ownId = deviceKeyZ32(this.signer.publicKey);
    // Deterministic initiator selection prevents crossed handshakes when both peers come online together.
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
        await this.closePeerLink(state.deviceId, true);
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
    const ownId = deviceKeyZ32(this.signer.publicKey);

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
          await this.closePeerLink(state.deviceId, true);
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
      this.host.hub.emit("companion.connected", `companion.connected:${state.deviceId}:${res.value.channel.sid}`, {
        deviceId: ownId,
        peerDeviceId: state.deviceId,
        peerRole: res.value.channel.peerRole,
      });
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
          await this.closePeerLink(state.deviceId, true);
        }
        return;
      }
      state.session?.channel.close();
      state.session = new CompanionSyncSession(res.value, this.engine);
      this.host.hub.emit("companion.connected", `companion.connected:${state.deviceId}:${res.value.sid}`, {
        deviceId: ownId,
        peerDeviceId: state.deviceId,
        peerRole: res.value.peerRole,
      });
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
          await this.closePeerLink(state.deviceId, true);
        }
        return;
      }
      for (const reply of res.value.replies) {
        try {
          state.link.sendDeviceFrame(reply as unknown as DeviceFrame);
        } catch {
          return;
        }
      }
      const msgKind = res.value.message.type;
      if (msgKind === "sync.delta") {
        let droppedAny = false;
        for (const item of res.value.message.items) {
          if (item.scope !== "contacts") continue;
          if (typeof item.payload.chat === "string") {
            const chatScope = `chat:${item.payload.chat}`;
            if (isCompanionScope(chatScope) && this.engine.isScopeDropped(chatScope)) {
              this.purgeScope(chatScope);
              droppedAny = true;
            }
          } else if (typeof item.payload.group === "string") {
            const groupScope = `group:${item.payload.group}`;
            if (isCompanionScope(groupScope) && this.engine.isScopeDropped(groupScope)) {
              this.purgeScope(groupScope);
              droppedAny = true;
            }
          }
        }
        if (droppedAny) {
          this.seedDroppedShapesFromState(this.host.engine.getState());
        }
      }

      const nextPeerCursors = this.engine.getPeerCursors(state.deviceId);
      const nextAckedCursors = this.engine.getAckedCursors(state.deviceId);
      const changed = JSON.stringify(nextPeerCursors) !== prevPeer || JSON.stringify(nextAckedCursors) !== prevAcked;
      const isHelloContinuation = msgKind === "sync.ack" && res.value.message.batchId === COMPANION_HELLO_MORE_BATCH_ID;
      const finishedBatch =
        !isHelloContinuation &&
        ((msgKind === "sync.delta" && !res.value.message.hasMore) ||
          (msgKind === "sync.ack" && res.value.replies.length === 0));

      if (changed || (msgKind === "sync.delta" && res.value.message.items.length > 0)) {
        this.scheduleSave();
      }
      if (finishedBatch) {
        state.syncEpoch++;
        if (msgKind === "sync.delta" && !res.value.message.batchId.startsWith("p-")) {
          state.helloSyncEpoch++;
        }
      }
      if (changed || (finishedBatch && state.forceSyncEvent)) {
        state.forceSyncEvent = false;
        const at = this.now();
        this.host.hub.emit("companion.synced", `companion.synced:${state.deviceId}:${at}`, {
          deviceId: ownId,
          peerDeviceId: state.deviceId,
          peerCursors: nextPeerCursors,
          ackedCursors: nextAckedCursors,
          pendingDeltas: this.engine.getPendingCountForPeer(state.deviceId),
        });
      }
      if (finishedBatch || changed) {
        this.notifySyncWaiters();
      }
    }
  }

  private sendStartSync(state: PeerLinkState, scopes?: CompanionScope[]): void {
    if (!state.session || state.session.channel.isClosed) return;
    const wireScopes = wireScopesFor(scopes);
    const hello = state.session.startSync({
      ...(wireScopes ? { scopes: wireScopes } : {}),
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
    const wireScopes = wireScopesFor(scopes);
    const pushed = state.session.pushUpdates({
      ...(wireScopes ? { scopes: wireScopes } : {}),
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

  private async closePeerLink(peerId: string, emitDisconnected: boolean): Promise<void> {
    const state = this.links.get(peerId);
    if (!state) return;
    this.links.delete(peerId);
    state.stopped = true;
    const hadSession = Boolean(state.session && !state.session.channel.isClosed);
    state.session?.channel.close();
    state.session = undefined;
    state.pending = undefined;
    await state.link.stop(false).catch(() => {});
    await Promise.all(state.endpoints.splice(0).map((ep) => ep.close().catch(() => {})));
    if (emitDisconnected && hadSession && this.signer) {
      const at = this.now();
      this.host.hub.emit("companion.disconnected", `companion.disconnected:${peerId}:${at}`, {
        deviceId: deviceKeyZ32(this.signer.publicKey),
        peerDeviceId: peerId,
      });
    }
  }

  private async closeAllPeerLinks(emitDisconnected: boolean): Promise<void> {
    await Promise.all([...this.links.keys()].map((id) => this.closePeerLink(id, emitDisconnected)));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.loadError && this.initialized && this.engine) {
      if (this.host.live && typeof this.host.engine.getMessage === "function") {
        if (this.enabled) {
          await this.seedFromCurrentEngine();
        } else {
          await this.reconcileStoredScopes(this.host.engine.getState());
        }
      } else {
        const state = this.host.engine.getState();
        const changed = this.enabled
          ? this.captureStateDeltas(state, false)
          : this.purgeRemovedStateScopes(state, false);
        if (changed) this.scheduleSave();
      }
    }
    this.closed = true;
    for (const off of this.unsubscribes.splice(0)) off();
    await this.closeAllPeerLinks(false);
    (this.fallbackTransport as { close?: () => void } | null)?.close?.();
    this.fallbackTransport = null;
    await this.flush();
    this.notifySyncWaiters();
  }

  /**
   * Records a deletion tombstone (`deleted: true`, payload `{ everyone }`) for `messageId` in `rawScope` (`chat:<id>` or
   * `group:<id>`), along with any reaction item referencing it, and a pin item of it for a delete for everyone. Also
   * updates an existing stored item while companion mode is disabled so deleted message text never remains in
   * `companion.json`. `removal`: deleted for everyone (`true`: mine or its author's removal) or here only (`false`,
   * Delete for me), which my other devices apply as such (WISP 07 § Delete items); unknown (`undefined`, an event that
   * does not say) keeps what an earlier call said of it, else for everyone. A removal of a message deleted here says it
   * again, now for everyone.
   */
  noteMessageDeleted(rawScope: string, messageId: string, at?: number, removal?: boolean): boolean {
    if (this.loadError || !this.initialized || !this.engine || !isCompanionScope(rawScope)) return false;
    const isGroup = rawScope.startsWith("group:");
    if (!isGroup && !rawScope.startsWith("chat:")) return false;
    if (this.engine.isScopeDropped(rawScope)) return false;

    const itemId = safeItemId(messageId);
    const timestamp = Math.max(0, Math.floor(at ?? this.now()));
    const existing = this.engine.getItem(rawScope, itemId);
    const hereOnly = this.engine.hasTombstone(rawScope, itemId) && this.engine.getWinning(rawScope, itemId)?.payload.everyone === false;
    const everyone = removal ?? !hereOnly;
    let changed = false;

    if (existing !== undefined || (this.enabled && (!this.engine.hasTombstone(rawScope, itemId) || (hereOnly && everyone)))) {
      const ts = existing ? Math.max(timestamp, existing.timestamp) : timestamp;
      if (
        this.appendWhenLoaded(
          {
            scope: rawScope,
            itemId,
            revision: this.nextRevision(rawScope, itemId),
            kind: isGroup ? "group.delete" : "chat.delete",
            timestamp: ts,
            deleted: true,
            payload: { everyone },
          },
          false,
        )
      ) {
        changed = true;
      }
    }

    for (const rel of this.engine.getScopeSnapshot(rawScope)) {
      // A delete here only leaves the chat's pin as it is: the contact, and my other devices, still have it pinned.
      const isPinRef =
        everyone &&
        (rel.kind === "chat.pin" || (rel.kind === "group.meta" && rel.itemId === "pin")) &&
        (rel.payload.messageId === messageId || rel.payload.ref === messageId);
      if (
        ((rel.kind === "chat.reaction" || rel.kind === "group.reaction") && rel.payload.messageId === messageId) ||
        isPinRef
      ) {
        if (
          this.appendWhenLoaded(
            {
              scope: rawScope,
              itemId: rel.itemId,
              revision: this.nextRevision(rawScope, rel.itemId),
              kind: rel.kind,
              timestamp: Math.max(timestamp, rel.timestamp),
              deleted: true,
              payload:
                (rel.kind === "chat.reaction" || rel.kind === "group.reaction") && typeof rel.payload.by === "string"
                  ? { messageId, by: rel.payload.by, emoji: "" }
                  : {},
            },
            false,
          )
        ) {
          changed = true;
        }
      }
    }

    if (changed) {
      this.scheduleSave();
      if (this.enabled) this.pushToConnectedPeers([rawScope]);
    }
    return changed;
  }

  /**
   * Supersedes or records a message row from the profile store (`chat:<id>` or `group:<id>`). When companion mode is
   * disabled, updates only items already held in `companion.json` (such as an edit replacing earlier text).
   */
  noteStoredMessage(rawScope: string, msg: StoredMessage): boolean {
    if (this.loadError || !this.initialized || !this.engine || !isCompanionScope(rawScope)) return false;
    const isGroup = rawScope.startsWith("group:");
    if (!isGroup && !rawScope.startsWith("chat:")) return false;
    if (this.engine.isScopeDropped(rawScope)) return false;
    if (isGroup ? Boolean(msg.paymentId || msg.groupPay || msg.event) : Boolean(msg.paymentId || msg.joinLine)) return false;

    const itemId = safeItemId(msg.id);
    const existing = this.engine.getItem(rawScope, itemId);
    if (!this.enabled && !existing) return false;

    const edits = msg.edit?.seq ?? 0;
    const prevEdits = typeof existing?.payload.edits === "number" ? existing.payload.edits : 0;
    if (existing && existing.payload.text === msg.text && edits <= prevEdits) return false;

    const payload = isGroup ? this.storedGroupPayload(msg) : this.storedChatPayload(msg);
    const kind = msg.edit ? (isGroup ? "group.edit" : "chat.edit") : (isGroup ? "group.message" : "chat.message");
    if (
      !this.appendWhenLoaded(
        {
          scope: rawScope,
          itemId,
          revision: this.nextRevision(rawScope, itemId, 1 + edits),
          kind,
          timestamp: Math.max(0, Math.floor(msg.timestamp), existing?.timestamp ?? 0),
          payload,
        },
        true,
      )
    ) {
      return false;
    }
    return true;
  }

  /** Reconciles `companion.json` against the profile store and flushes any pending write before returning. */
  async reconcileAndFlush(): Promise<void> {
    if (!this.loadError && this.initialized && this.engine) {
      if (this.enabled) {
        await this.seedFromCurrentEngine();
      } else {
        await this.reconcileStoredScopes(this.host.engine.getState());
      }
    }
    await this.flush();
  }

  // ---------- baseline & live event capture ----------

  private async collectScopeMessages(linkId: string): Promise<{ messages: StoredMessage[]; complete: boolean }> {
    const pages: (readonly StoredMessage[])[] = [];
    const seenCursors = new Set<string>();
    let total = 0;
    let before: string | undefined;
    let complete = false;

    while (total < COMPANION_SYNC_LIMITS.defaultMaxEntriesPerScope) {
      const remaining = COMPANION_SYNC_LIMITS.defaultMaxEntriesPerScope - total;
      const limit = Math.min(SEED_PAGE_LIMIT, remaining);
      const page = await this.host.engine
        .messagePage({ linkId, limit, ...(before !== undefined ? { before } : {}) })
        .catch(() => ({ messages: [] as StoredMessage[], more: false }));
      if (page.messages.length === 0) {
        complete = true;
        break;
      }
      const oldestId = page.messages[0]!.id;
      if (seenCursors.has(oldestId)) {
        complete = !page.more;
        break;
      }
      seenCursors.add(oldestId);
      pages.push(page.messages);
      total += page.messages.length;
      if (!page.more) {
        complete = true;
        break;
      }
      before = oldestId;
    }

    if (pages.length === 0) return { messages: [], complete };
    if (pages.length === 1) return { messages: [...pages[0]!], complete };
    const chronological: StoredMessage[] = [];
    for (let i = pages.length - 1; i >= 0; i--) {
      for (const msg of pages[i]!) chronological.push(msg);
    }
    return { messages: chronological, complete };
  }

  private seedMessageAndReactions(scope: CompanionScope, msg: StoredMessage, isGroup: boolean): boolean {
    if (!this.engine) return false;
    if (isGroup ? Boolean(msg.paymentId || msg.groupPay || msg.event) : Boolean(msg.paymentId || msg.joinLine)) {
      return false;
    }
    let changed = false;
    const itemId = safeItemId(msg.id);
    if (!this.engine.getItem(scope, itemId) && !this.engine.hasTombstone(scope, itemId)) {
      if (
        this.appendSafe(
          {
            scope,
            itemId,
            revision: this.nextRevision(scope, itemId, 1 + (msg.edit?.seq ?? 0)),
            kind: msg.edit ? (isGroup ? "group.edit" : "chat.edit") : (isGroup ? "group.message" : "chat.message"),
            timestamp: Math.max(0, Math.floor(msg.timestamp)),
            payload: isGroup ? this.storedGroupPayload(msg) : this.storedChatPayload(msg),
          },
          false,
        )
      ) {
        changed = true;
      }
    }

    if (msg.reactions) {
      const ownId = this.ownDeviceId;
      const rxKind = isGroup ? "group.reaction" : "chat.reaction";
      for (const [by, rx] of Object.entries(msg.reactions)) {
        if (!by || !rx || typeof rx !== "object") continue;
        const rxItemId = safeItemId(`rx:${msg.id}:${by}`);
        const curRx = this.engine.getItem(scope, rxItemId);
        const curRev = this.engine.getItemRevision(scope, rxItemId);
        const minRev = Math.max(1, Math.floor(typeof rx.n === "number" ? rx.n : 1));
        const rxTs = Math.max(
          0,
          Math.floor(typeof rx.at === "number" ? rx.at : msg.timestamp),
          curRx?.timestamp ?? 0,
        );
        if (!rx.e) {
          if (
            curRx &&
            (minRev > curRev || (ownId !== null && curRx.authorDevice === ownId)) &&
            this.appendSafe(
              {
                scope,
                itemId: rxItemId,
                revision: this.nextRevision(scope, rxItemId, minRev),
                kind: rxKind,
                timestamp: rxTs,
                deleted: true,
                payload: { messageId: msg.id, by, emoji: "" },
              },
              false,
            )
          ) {
            changed = true;
          }
          continue;
        }
        if (curRx && curRx.payload.emoji === rx.e) continue;
        if (curRev >= minRev && (!curRx || curRx.authorDevice !== ownId)) continue;
        if (
          this.appendSafe(
            {
              scope,
              itemId: rxItemId,
              revision: this.nextRevision(scope, rxItemId, minRev),
              kind: rxKind,
              timestamp: rxTs,
              payload: {
                messageId: msg.id,
                by,
                emoji: rx.e,
              },
            },
            false,
          )
        ) {
          changed = true;
        }
      }
    }

    return changed;
  }

  private async seedFromCurrentEngine(): Promise<void> {
    if (this.loadError || !this.enabled || !this.engine) return;
    const current = this.host.engine.getState();
    let changed = this.captureStateDeltas(current, false);
    for (const link of current.links) {
      const scope = `chat:${link.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope)) continue;
      const collected = await this.collectScopeMessages(link.id);
      if (await this.reconcileScopeItems(link.id, scope, false, { messages: collected.messages, more: !collected.complete })) {
        changed = true;
      }
      for (const msg of collected.messages) {
        if (this.seedMessageAndReactions(scope, msg, false)) changed = true;
      }
    }
    for (const group of current.groups) {
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope)) continue;
      const linkId = `group:${group.id}`;
      const collected = await this.collectScopeMessages(linkId);
      if (await this.reconcileScopeItems(linkId, scope, true, { messages: collected.messages, more: !collected.complete })) {
        changed = true;
      }
      for (const msg of collected.messages) {
        if (this.seedMessageAndReactions(scope, msg, true)) changed = true;
      }
    }
    if (changed) {
      this.scheduleSave();
      if (this.enabled) this.pushToConnectedPeers();
    }
  }

  private async reconcileStoredScopes(current: EngineState): Promise<void> {
    if (this.loadError || !this.initialized || !this.engine) return;
    const hasGetMessage = typeof this.host.engine.getMessage === "function";
    let changed = this.purgeRemovedStateScopes(current, false);
    for (const link of current.links) {
      const scope = `chat:${link.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope) || !this.engine.hasLiveItems(scope)) continue;
      const collected = hasGetMessage ? undefined : await this.collectScopeMessages(link.id);
      const page = collected ? { messages: collected.messages, more: !collected.complete } : undefined;
      if (await this.reconcileScopeItems(link.id, scope, false, page)) changed = true;
    }
    for (const group of current.groups) {
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope) || this.engine.isScopeDropped(scope)) continue;
      if (!this.engine.hasLiveItems(scope, "meta")) continue;
      const linkId = `group:${group.id}`;
      const collected = hasGetMessage ? undefined : await this.collectScopeMessages(linkId);
      const page = collected ? { messages: collected.messages, more: !collected.complete } : undefined;
      if (await this.reconcileScopeItems(linkId, scope, true, page)) changed = true;
    }
    if (changed) {
      this.scheduleSave();
      if (this.enabled) this.pushToConnectedPeers();
    }
  }

  private async reconcileScopeItems(
    linkId: string,
    scope: CompanionScope,
    isGroup: boolean,
    page?: { messages: readonly StoredMessage[]; more: boolean },
  ): Promise<boolean> {
    if (!this.engine) return false;
    const getMsg = this.host.engine.getMessage?.bind(this.host.engine);
    if (!getMsg && !page) return false;

    const existingItems = this.engine.getScopeSnapshot(scope);
    if (existingItems.length === 0) return false;

    const byId = new Map<string, StoredMessage | null>();
    if (page) {
      for (const m of page.messages) byId.set(m.id, m);
    }

    const lookup = async (msgId: string): Promise<StoredMessage | undefined> => {
      if (byId.has(msgId)) return byId.get(msgId) ?? undefined;
      if (page && !page.more) {
        byId.set(msgId, null);
        return undefined;
      }
      if (!getMsg) return undefined;
      const row = await getMsg(linkId, msgId).catch(() => undefined);
      byId.set(msgId, row ?? null);
      return row;
    };

    const ownId = this.ownDeviceId;
    let changed = false;
    for (const existing of existingItems) {
      const isOwnItem = ownId !== null && existing.authorDevice === ownId;
      if (
        existing.kind === "chat.message" ||
        existing.kind === "chat.edit" ||
        existing.kind === "group.message" ||
        existing.kind === "group.edit"
      ) {
        const msgId = typeof existing.payload.id === "string" ? existing.payload.id : existing.itemId;
        const stored = await lookup(msgId);
        if (!stored) {
          if (!isOwnItem) continue;
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId),
                kind: isGroup ? "group.delete" : "chat.delete",
                timestamp: Math.max(this.now(), existing.timestamp),
                deleted: true,
                // Why it went is not known here: for everyone, as before the flag.
                payload: { everyone: true },
              },
              false,
            )
          ) {
            changed = true;
          }
          continue;
        }
        const excluded = isGroup
          ? Boolean(stored.paymentId || stored.groupPay || stored.event)
          : Boolean(stored.paymentId || stored.joinLine);
        if (excluded) {
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId),
                kind: isGroup ? "group.delete" : "chat.delete",
                timestamp: Math.max(this.now(), existing.timestamp),
                deleted: true,
                // Why it went is not known here: for everyone, as before the flag.
                payload: { everyone: true },
              },
              false,
            )
          ) {
            changed = true;
          }
          continue;
        }
        const storedEdits = stored.edit?.seq ?? 0;
        const prevEdits = typeof existing.payload.edits === "number" ? existing.payload.edits : 0;
        if (storedEdits > prevEdits || (storedEdits === prevEdits && isOwnItem && stored.text !== existing.payload.text)) {
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId, 1 + storedEdits),
                kind: stored.edit ? (isGroup ? "group.edit" : "chat.edit") : (isGroup ? "group.message" : "chat.message"),
                timestamp: Math.max(0, Math.floor(stored.timestamp), existing.timestamp),
                payload: isGroup ? this.storedGroupPayload(stored) : this.storedChatPayload(stored),
              },
              false,
            )
          ) {
            changed = true;
          }
        }
        continue;
      }

      if (existing.kind === "chat.reaction" || existing.kind === "group.reaction") {
        if (!isOwnItem) continue;
        const msgId = typeof existing.payload.messageId === "string" ? existing.payload.messageId : "";
        const by = typeof existing.payload.by === "string" ? existing.payload.by : "";
        const stored = msgId ? await lookup(msgId) : undefined;
        const emoji = stored?.reactions?.[by]?.e ?? "";
        if (!stored || !emoji) {
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId),
                kind: existing.kind,
                timestamp: Math.max(this.now(), existing.timestamp),
                deleted: true,
                payload: msgId && by ? { messageId: msgId, by, emoji: "" } : {},
              },
              false,
            )
          ) {
            changed = true;
          }
        } else if (emoji !== existing.payload.emoji) {
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId),
                kind: existing.kind,
                timestamp: Math.max(this.now(), existing.timestamp),
                payload: { messageId: msgId, by, emoji },
              },
              false,
            )
          ) {
            changed = true;
          }
        }
        continue;
      }

      if (existing.kind === "chat.pin" || (existing.kind === "group.meta" && existing.itemId === "pin")) {
        if (!isOwnItem) continue;
        const pinMsgId = typeof existing.payload.messageId === "string" ? existing.payload.messageId : "";
        if (pinMsgId && !(await lookup(pinMsgId))) {
          if (
            this.appendWhenLoaded(
              {
                scope,
                itemId: existing.itemId,
                revision: this.nextRevision(scope, existing.itemId),
                kind: existing.kind,
                timestamp: Math.max(this.now(), existing.timestamp),
                deleted: true,
                payload: {},
              },
              false,
            )
          ) {
            changed = true;
          }
        }
      }
    }

    return changed;
  }

  private storedChatPayload(msg: StoredMessage): { [key: string]: JsonValue } {
    return {
      id: msg.id,
      from: msg.sender,
      text: msg.text,
      timestamp: Math.max(0, Math.floor(msg.timestamp)),
      ...(msg.edit ? { edits: msg.edit.seq } : {}),
      ...(typeof msg.sentAt === "number" ? { sentAt: Math.floor(msg.sentAt) } : {}),
      ...(msg.nick ? { nick: msg.nick } : {}),
      ...(msg.replyTo?.messageId ? { replyToId: msg.replyTo.messageId } : {}),
      ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded! } : {}),
      ...(msg.file ? { file: { id: msg.file.id, name: msg.file.name, size: msg.file.size, mime: msg.file.mime } } : {}),
    };
  }

  private storedGroupPayload(msg: StoredMessage): { [key: string]: JsonValue } {
    return {
      id: msg.id,
      from: msg.sender,
      text: msg.text,
      timestamp: Math.max(0, Math.floor(msg.timestamp)),
      ...(msg.edit ? { edits: msg.edit.seq } : {}),
      ...(msg.member ? { member: msg.member } : {}),
      ...(msg.nick ? { nick: msg.nick } : {}),
      ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded! } : {}),
      ...(msg.mentioned
        ? { mentioned: true, ...(msg.mentionedByEdit ? { mentionedByEdit: true } : {}) }
        : msg.edit
          ? { mentioned: false }
          : {}),
    };
  }

  private purgeScope(scope: CompanionScope): boolean {
    const dropped = this.engine?.dropScope(scope) ?? false;
    if (scope.startsWith("group:")) {
      this.groupPinShapes.delete(scope.slice(6));
    } else if (scope.startsWith("chat:")) {
      this.chatPinShapes.delete(scope.slice(5));
    }
    let removedRevs = false;
    const prefix = `${scope}\0`;
    for (const key of [...this.revisions.keys()]) {
      if (key.startsWith(prefix)) {
        this.revisions.delete(key);
        removedRevs = true;
      }
    }
    return dropped || removedRevs;
  }

  private appendWhenLoaded(input: CompanionDeltaInput, persist = true): boolean {
    if (this.loadError || !this.initialized || !this.engine) return false;
    const res = this.engine.appendDelta(input);
    if (!res.ok) return false;
    const revKey = `${input.scope}\0${input.itemId}`;
    if (input.revision > (this.revisions.get(revKey) ?? 0)) {
      this.revisions.set(revKey, input.revision);
    }
    if (persist) {
      this.scheduleSave();
      if (this.enabled) this.pushToConnectedPeers([input.scope]);
    }
    return true;
  }

  private appendSafe(input: CompanionDeltaInput, persist = true): boolean {
    if (!this.enabled) return false;
    return this.appendWhenLoaded(input, persist);
  }

  private onEngineState(state: EngineState): void {
    if (this.loadError || !this.initialized || !this.engine) return;
    if (!this.enabled) {
      if (this.purgeRemovedStateScopes(state, false)) {
        this.scheduleSave();
      }
      return;
    }
    if (this.captureStateDeltas(state, false)) {
      this.scheduleSave();
      this.pushToConnectedPeers();
    }
  }

  private purgeRemovedStateScopes(state: EngineState, persistEach: boolean): boolean {
    if (!this.engine) return false;
    let changed = false;
    const seenChats = new Set(state.links.map((l) => l.id));
    const seenGroups = new Set(state.groups.map((g) => g.id));

    const removeLocalChat = (oldChat: string) => {
      this.contactShapes.delete(oldChat);
      const chatScope = `chat:${oldChat}`;
      if (isCompanionScope(chatScope) && this.purgeScope(chatScope)) {
        changed = true;
      }
      const itemId = safeItemId(`contact:${oldChat}`);
      if (
        !this.engine!.hasTombstone("contacts", itemId) &&
        this.appendWhenLoaded(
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
    };

    const removeLocalGroup = (oldGroup: string) => {
      this.groupShapes.delete(oldGroup);
      const groupScope = `group:${oldGroup}`;
      if (isCompanionScope(groupScope) && this.purgeScope(groupScope)) {
        changed = true;
      }
      const groupRefId = safeItemId(`group:${oldGroup}`);
      if (
        !this.engine!.hasTombstone("contacts", groupRefId) &&
        this.appendWhenLoaded(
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
    };

    for (const oldChat of [...this.contactShapes.keys()]) {
      if (!seenChats.has(oldChat)) removeLocalChat(oldChat);
    }
    for (const oldGroup of [...this.groupShapes.keys()]) {
      if (!seenGroups.has(oldGroup)) removeLocalGroup(oldGroup);
    }

    if (typeof this.host.engine.getMessage === "function") {
      const ownId = this.ownDeviceId;
      if (ownId) {
        for (const rawScope of this.engine.listScopes()) {
          if (rawScope.startsWith("chat:")) {
            const chatId = rawScope.slice(5);
            if (!seenChats.has(chatId) && this.engine.scopeHasAuthor(rawScope, ownId)) {
              removeLocalChat(chatId);
            }
          } else if (rawScope.startsWith("group:")) {
            const groupId = rawScope.slice(6);
            if (!seenGroups.has(groupId) && this.engine.scopeHasAuthor(rawScope, ownId)) {
              removeLocalGroup(groupId);
            }
          }
        }
      }
    }

    return changed;
  }

  private captureStateDeltas(state: EngineState, persistEach: boolean): boolean {
    let changed = false;
    for (const link of state.links) {
      // The engine keeps an unchanged chat's view: the same object, still held as its shape here, walks to no change
      // (dropped, it is left; not dropped, its shape is the same), so it is not walked on every state.
      const seen = this.linkShapes.get(link);
      if (seen !== undefined && seen === this.contactShapes.get(link.id)) continue;
      const itemId = safeItemId(`contact:${link.id}`);
      const chatScope = `chat:${link.id}`;
      const wasDropped =
        Boolean(isCompanionScope(chatScope) && this.engine?.isScopeDropped(chatScope)) ||
        Boolean(this.engine?.hasTombstone("contacts", itemId));
      const shape = this.contactShapeOf(link);
      this.linkShapes.set(link, shape);
      const prev = this.contactShapes.get(link.id);
      if (wasDropped && prev !== undefined) continue;
      if (isCompanionScope(chatScope)) this.engine?.undropScope(chatScope);
      if (prev === shape && !wasDropped) continue;
      const wasVerified = prev?.endsWith("|1") ?? false;
      this.contactShapes.set(link.id, shape);
      if (!prev && !wasDropped && this.engine?.getItem("contacts", itemId)) {
        const cur = this.engine.getItem("contacts", itemId)!;
        if (
          cur.payload.peer === (link.peerPubKeyZ32 || null) &&
          cur.payload.label === (link.label ?? null) &&
          cur.payload.peerName === (link.peerNick ?? null) &&
          cur.payload.verified === Boolean(link.peerVerified)
        ) {
          continue;
        }
      }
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

    for (const group of state.groups) {
      const scope = `group:${group.id}`;
      if (!isCompanionScope(scope)) continue;
      const groupRefId = safeItemId(`group:${group.id}`);
      const wasDropped = Boolean(this.engine?.isScopeDropped(scope) || this.engine?.hasTombstone("contacts", groupRefId));
      const shape = this.groupShapeOf(group);
      const prevGroup = this.groupShapes.get(group.id);
      if (wasDropped && prevGroup !== undefined) continue;
      if (prevGroup === shape && !wasDropped) continue;
      this.groupShapes.set(group.id, shape);
      if (wasDropped) {
        this.engine?.undropScope(scope);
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
      const groupRefId = safeItemId(`group:${group.id}`);
      if (!isCompanionScope(scope) || this.engine?.isScopeDropped(scope) || this.engine?.hasTombstone("contacts", groupRefId)) {
        continue;
      }
      const fullPin: Partial<StoredPin> & PinView = this.host.engine.groups?.pinShown(group.id) ?? group.pin;
      const removed = !fullPin.id;
      const pinShape = `${fullPin.id}|${removed ? 1 : 0}|${fullPin.n ?? ""}|${fullPin.sig ?? ""}`;
      if (this.groupPinShapes.get(group.id) === pinShape) continue;
      this.groupPinShapes.set(group.id, pinShape);
      const curPin = this.engine?.getItem(scope, "pin");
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

    // A 1:1 chat's pin or unpin made here: the contact's come as `chat.pinned` events, this profile's own only show in
    // the state (the hub says nothing of them).
    for (const link of state.links) {
      const pin = link.pin;
      if (!pin || pin.by !== "me") continue;
      const scope = `chat:${link.id}`;
      if (!isCompanionScope(scope) || this.engine?.isScopeDropped(scope)) continue;
      const removed = !pin.id;
      const pinShape = `${pin.id}|${pin.at}`;
      if (this.chatPinShapes.get(link.id) === pinShape) continue;
      this.chatPinShapes.set(link.id, pinShape);
      // Written only when newer than what the store holds: this state never takes a pin or unpin made on another
      // device, so after a restart (the shapes are in memory only) its older pin must not come back over theirs.
      const stored = this.engine?.getWinning(scope, "pin");
      if (removed && (!stored || stored.deleted)) continue;
      if (stored && stored.timestamp >= pin.at) continue;
      if (
        this.appendSafe(
          {
            scope,
            itemId: "pin",
            revision: this.nextRevision(scope, "pin"),
            kind: "chat.pin",
            timestamp: Math.max(1, Math.floor(pin.at)),
            deleted: removed,
            payload: removed ? {} : { messageId: pin.messageId ?? null, ref: pin.id, by: "me" },
          },
          persistEach,
        )
      ) {
        changed = true;
      }
    }

    if (this.purgeRemovedStateScopes(state, persistEach)) {
      changed = true;
    }

    // Safe non-wallet, non-secret settings only.
    const settings = state.settings;
    for (const key of SAFE_SETTING_KEYS) {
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

  private onGhostlyEvent(event: GhostlyEvent): void {
    if (this.loadError || !this.initialized || !this.engine) return;
    // Never capture companion's own events, payment events, or wallet events.
    if (event.type.startsWith("companion.") || event.type.startsWith("payment.") || event.type.startsWith("wallet.")) return;

    const now = typeof event.at === "number" ? Math.max(0, Math.floor(event.at)) : this.now();

    if (event.type === "message.deleted") {
      const chat = typeof event.chat === "string" ? event.chat : "";
      if (typeof event.messageId === "string") {
        this.noteMessageDeleted(`chat:${chat}`, event.messageId, now);
      }
      return;
    }

    if (event.type === "group.deleted") {
      const group = typeof event.group === "string" ? event.group : "";
      if (typeof event.messageId === "string") {
        this.noteMessageDeleted(`group:${group}`, event.messageId, now);
      }
      return;
    }

    if (event.type === "message.edited") {
      const chat = typeof event.chat === "string" ? event.chat : "";
      const scope = `chat:${chat}`;
      if (!isCompanionScope(scope) || typeof event.messageId !== "string") return;
      const msg = event.message as Record<string, unknown> | undefined;
      if (msg?.payment !== undefined) return;
      const itemId = safeItemId(event.messageId);
      const existing = this.engine.getItem(scope, itemId);
      if (!this.enabled && !existing) return;
      const edits = typeof event.edits === "number" ? event.edits : 1;
      const text = typeof msg?.text === "string" ? msg.text : "";
      const prevEdits = typeof existing?.payload.edits === "number" ? existing.payload.edits : 0;
      if (existing && existing.payload.text === text && edits <= prevEdits) return;
      const from =
        msg?.from === "me" || msg?.from === "peer"
          ? msg.from
          : existing?.payload.from === "me" || existing?.payload.from === "peer"
            ? existing.payload.from
            : undefined;
      const nick = typeof msg?.nick === "string" ? msg.nick : typeof existing?.payload.nick === "string" ? existing.payload.nick : undefined;
      const sentAt =
        typeof msg?.sentAt === "number"
          ? Math.floor(msg.sentAt)
          : typeof existing?.payload.sentAt === "number"
            ? Math.floor(existing.payload.sentAt)
            : undefined;
      const replyObj = msg?.replyTo && typeof msg.replyTo === "object" ? (msg.replyTo as { id?: unknown }) : undefined;
      const replyToId =
        typeof replyObj?.id === "string"
          ? replyObj.id
          : typeof existing?.payload.replyToId === "string"
            ? existing.payload.replyToId
            : undefined;
      const forwarded = readForwarded(msg?.forwarded) ?? readForwarded(existing?.payload.forwarded);
      const fileObj = msg?.file && typeof msg.file === "object" ? (msg.file as Record<string, unknown>) : undefined;
      const existingFile =
        existing?.payload.file && typeof existing.payload.file === "object" && !Array.isArray(existing.payload.file)
          ? (existing.payload.file as { [key: string]: JsonValue })
          : undefined;
      this.appendWhenLoaded({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId, 1 + edits),
        kind: "chat.edit",
        timestamp: Math.max(now, existing?.timestamp ?? 0),
        payload: {
          id: event.messageId,
          ...(from ? { from } : {}),
          text,
          edits,
          timestamp: typeof msg?.timestamp === "number" ? Math.max(0, Math.floor(msg.timestamp)) : (typeof existing?.payload.timestamp === "number" ? existing.payload.timestamp : now),
          ...(sentAt !== undefined ? { sentAt } : {}),
          ...(nick ? { nick } : {}),
          ...(replyToId ? { replyToId } : {}),
          ...(forwarded ? { forwarded } : {}),
          ...(fileObj && typeof fileObj.id === "string"
            ? {
                file: {
                  id: fileObj.id,
                  name: typeof fileObj.name === "string" ? fileObj.name : "",
                  size: typeof fileObj.size === "number" ? fileObj.size : 0,
                  mime: typeof fileObj.mime === "string" ? fileObj.mime : "application/octet-stream",
                },
              }
            : existingFile
              ? { file: existingFile }
              : {}),
        },
      });
      return;
    }

    if (event.type === "group.message.edited") {
      const group = typeof event.group === "string" ? event.group : "";
      const scope = `group:${group}`;
      if (!isCompanionScope(scope) || typeof event.messageId !== "string") return;
      const msg = event.message as Record<string, unknown> | undefined;
      const itemId = safeItemId(event.messageId);
      const existing = this.engine.getItem(scope, itemId);
      if (!this.enabled && !existing) return;
      const edits = typeof event.edits === "number" ? event.edits : 1;
      const text = typeof msg?.text === "string" ? msg.text : "";
      const prevEdits = typeof existing?.payload.edits === "number" ? existing.payload.edits : 0;
      // The event's message is messageJson, which writes `mentioned` only when true: on an edit, no field is an edit
      // that names me no more, and the item says so (as storedGroupPayload does), or the app keeps the "@".
      const mentioned = msg?.mentioned === true;
      if (existing && existing.payload.text === text && edits <= prevEdits && (existing.payload.mentioned === true) === mentioned) return;
      const from =
        msg?.from === "me" || msg?.from === "peer"
          ? msg.from
          : existing?.payload.from === "me" || existing?.payload.from === "peer"
            ? existing.payload.from
            : undefined;
      const member = typeof msg?.member === "string" ? msg.member : typeof existing?.payload.member === "string" ? existing.payload.member : undefined;
      const nick = typeof msg?.nick === "string" ? msg.nick : typeof existing?.payload.nick === "string" ? existing.payload.nick : undefined;
      const forwarded = readForwarded(msg?.forwarded) ?? readForwarded(existing?.payload.forwarded);
      const wasInitiallyMentioned = existing?.payload.mentioned === true && existing.payload.mentionedByEdit !== true;
      const mentionedByEdit =
        mentioned === true && (msg?.mentionedByEdit === true || (existing !== undefined && !wasInitiallyMentioned));
      this.appendWhenLoaded({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId, 1 + edits),
        kind: "group.edit",
        timestamp: Math.max(now, existing?.timestamp ?? 0),
        payload: {
          id: event.messageId,
          ...(from ? { from } : {}),
          text,
          edits,
          timestamp: typeof msg?.timestamp === "number" ? Math.max(0, Math.floor(msg.timestamp)) : (typeof existing?.payload.timestamp === "number" ? existing.payload.timestamp : now),
          ...(member ? { member } : {}),
          ...(nick ? { nick } : {}),
          ...(forwarded ? { forwarded } : {}),
          mentioned,
          ...(mentionedByEdit ? { mentionedByEdit: true } : {}),
        },
      });
      return;
    }

    if (event.type === "message.reaction") {
      const chat = typeof event.chat === "string" ? event.chat : "";
      const scope = `chat:${chat}`;
      if (!isCompanionScope(scope) || typeof event.messageId !== "string" || typeof event.by !== "string") return;
      const itemId = safeItemId(`rx:${event.messageId}:${event.by}`);
      const removed = event.removed === true;
      if (!this.enabled) {
        if (removed && this.engine.getItem(scope, itemId)) {
          this.appendWhenLoaded({
            scope,
            itemId,
            revision: this.nextRevision(scope, itemId),
            kind: "chat.reaction",
            timestamp: now,
            deleted: true,
            payload: { messageId: event.messageId, by: event.by, emoji: "" },
          });
        }
        return;
      }
      this.appendSafe({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId),
        kind: "chat.reaction",
        timestamp: now,
        deleted: removed,
        payload: {
          messageId: event.messageId,
          by: event.by,
          emoji: removed ? "" : typeof event.emoji === "string" ? event.emoji : "",
        },
      });
      return;
    }

    if (event.type === "chat.pinned") {
      const chat = typeof event.chat === "string" ? event.chat : "";
      const scope = `chat:${chat}`;
      if (!isCompanionScope(scope)) return;
      const removed = event.removed === true;
      if (!this.enabled) {
        if (removed && this.engine.getItem(scope, "pin")) {
          this.appendWhenLoaded({
            scope,
            itemId: "pin",
            revision: this.nextRevision(scope, "pin"),
            kind: "chat.pin",
            timestamp: now,
            deleted: true,
            payload: {},
          });
        }
        return;
      }
      this.appendSafe({
        scope,
        itemId: "pin",
        revision: this.nextRevision(scope, "pin"),
        kind: "chat.pin",
        timestamp: now,
        deleted: removed,
        payload: removed
          ? {}
          : {
              messageId: typeof event.messageId === "string" ? event.messageId : null,
              ref: typeof event.ref === "string" ? event.ref : null,
              by: typeof event.by === "string" ? event.by : null,
            },
      });
      return;
    }

    if (event.type === "group.pinned") {
      const group = typeof event.group === "string" ? event.group : "";
      const scope = `group:${group}`;
      if (!isCompanionScope(scope)) return;
      const removed = event.removed === true;
      const statePin: Partial<StoredPin> | undefined =
        this.host.engine.groups?.pinShown(group) ?? this.host.engine.getState().groups.find((g) => g.id === group)?.pin;
      const curPin = this.engine.getItem(scope, "pin");
      const pinTs = Math.max(1, now, curPin?.timestamp ?? 0);
      const matchesEvent = statePin !== undefined && (removed ? !statePin.id : statePin.id === event.ref);
      const sigFields = matchesEvent
        ? {
            ...(typeof statePin.n === "number" ? { n: statePin.n } : {}),
            ...(typeof statePin.k === "string" ? { k: statePin.k } : {}),
            ...(typeof statePin.sig === "string" ? { sig: statePin.sig } : {}),
          }
        : {};
      if (!this.enabled) {
        if (removed && curPin) {
          this.appendWhenLoaded({
            scope,
            itemId: "pin",
            revision: this.nextRevision(scope, "pin"),
            kind: "group.meta",
            timestamp: pinTs,
            deleted: true,
            payload: {
              ...(typeof event.by === "string" ? { by: event.by } : {}),
              ...sigFields,
            },
          });
        }
        return;
      }
      this.appendSafe({
        scope,
        itemId: "pin",
        revision: this.nextRevision(scope, "pin"),
        kind: "group.meta",
        timestamp: pinTs,
        deleted: removed,
        payload: removed
          ? {
              ...(typeof event.by === "string" ? { by: event.by } : {}),
              ...sigFields,
            }
          : {
              messageId: typeof event.messageId === "string" ? event.messageId : null,
              ref: typeof event.ref === "string" ? event.ref : null,
              by: typeof event.by === "string" ? event.by : null,
              ...sigFields,
            },
      });
      return;
    }

    if (event.type === "group.reaction") {
      const group = typeof event.group === "string" ? event.group : "";
      const scope = `group:${group}`;
      if (!isCompanionScope(scope) || typeof event.messageId !== "string" || typeof event.by !== "string") return;
      const itemId = safeItemId(`rx:${event.messageId}:${event.by}`);
      const removed = event.removed === true;
      if (!this.enabled) {
        if (removed && this.engine.getItem(scope, itemId)) {
          this.appendWhenLoaded({
            scope,
            itemId,
            revision: this.nextRevision(scope, itemId),
            kind: "group.reaction",
            timestamp: now,
            deleted: true,
            payload: { messageId: event.messageId, by: event.by, emoji: "" },
          });
        }
        return;
      }
      this.appendSafe({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId),
        kind: "group.reaction",
        timestamp: now,
        deleted: removed,
        payload: {
          messageId: event.messageId,
          by: event.by,
          emoji: removed ? "" : typeof event.emoji === "string" ? event.emoji : "",
        },
      });
      return;
    }

    if (!this.enabled) return;

    // A refused payment's line (`chat.notice`) is a row of the chat as any other, kept as the contact's.
    if (event.type === "message.received" || event.type === "message.sent" || event.type === "chat.notice") {
      const chat = typeof event.chat === "string" ? event.chat : "";
      const scope = `chat:${chat}`;
      if (!isCompanionScope(scope)) return;
      const msg = event.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg.id !== "string" || msg.payment !== undefined) return;
      const itemId = safeItemId(msg.id);
      const timestamp = typeof msg.timestamp === "number" ? Math.max(0, Math.floor(msg.timestamp)) : now;
      const replyTo = msg.replyTo && typeof msg.replyTo === "object" ? (msg.replyTo as { id?: unknown }) : undefined;
      const file = msg.file && typeof msg.file === "object" ? (msg.file as Record<string, unknown>) : undefined;
      this.appendSafe({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId),
        kind: "chat.message",
        timestamp,
        payload: {
          id: msg.id,
          from: typeof msg.from === "string" ? msg.from : event.type === "message.sent" ? "me" : "peer",
          text: typeof msg.text === "string" ? msg.text : "",
          timestamp,
          ...(typeof msg.sentAt === "number" ? { sentAt: Math.floor(msg.sentAt) } : {}),
          ...(typeof msg.nick === "string" ? { nick: msg.nick } : {}),
          ...(typeof replyTo?.id === "string" ? { replyToId: replyTo.id } : {}),
          ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded as number } : {}),
          ...(file && typeof file.id === "string"
            ? {
                file: {
                  id: file.id,
                  name: typeof file.name === "string" ? file.name : "",
                  size: typeof file.size === "number" ? file.size : 0,
                  mime: typeof file.mime === "string" ? file.mime : "application/octet-stream",
                },
              }
            : {}),
        },
      });
      return;
    }

    if (event.type === "group.message" || event.type === "group.sent") {
      const group = typeof event.group === "string" ? event.group : "";
      const scope = `group:${group}`;
      if (!isCompanionScope(scope)) return;
      const msg = event.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg.id !== "string" || msg.payment !== undefined || msg.groupPay !== undefined) return;
      const itemId = safeItemId(msg.id);
      const timestamp = typeof msg.timestamp === "number" ? Math.max(0, Math.floor(msg.timestamp)) : now;
      this.appendSafe({
        scope,
        itemId,
        revision: this.nextRevision(scope, itemId),
        kind: "group.message",
        timestamp,
        payload: {
          id: msg.id,
          from: typeof msg.from === "string" ? msg.from : event.type === "group.sent" ? "me" : "peer",
          text: typeof msg.text === "string" ? msg.text : "",
          timestamp,
          ...(typeof msg.member === "string" ? { member: msg.member } : {}),
          ...(typeof msg.nick === "string" ? { nick: msg.nick } : {}),
          ...(readForwarded(msg.forwarded) ? { forwarded: msg.forwarded as number } : {}),
          ...(msg.mentioned === true ? { mentioned: true } : {}),
        },
      });
    }
  }
}

export const COMPANION_METHODS: Record<string, Method> = {
  async "companion.status"(ctx, params) {
    onlyKeys(params, "companion.status", ["showSecret"]);
    return ctx.companion.status({ showSecret: bool(params, "showSecret") });
  },

  async "companion.on"(ctx, params) {
    onlyKeys(params, "companion.on", ["role", "deviceSetSecret", "devices", "revoke", "showSecret"]);
    const roleRaw = optStr(params, "role");
    if (roleRaw !== undefined && roleRaw !== "companion" && roleRaw !== "client") {
      throw new CliError("bad_request", `role must be companion or client, not ${shownValue(roleRaw)}`);
    }
    return ctx.companion.enable({
      role: roleRaw as CompanionRole | undefined,
      deviceSetSecret: optStr(params, "deviceSetSecret"),
      devices: list(params, "devices"),
      revoke: list(params, "revoke"),
      showSecret: bool(params, "showSecret"),
    });
  },

  async "companion.off"(ctx, params) {
    onlyKeys(params, "companion.off", []);
    return ctx.companion.disable();
  },

  async "companion.sync"(ctx, params) {
    onlyKeys(params, "companion.sync", ["device", "scopes", "timeout"]);
    const timeout = !given(params, "timeout") ? undefined : num(params, "timeout", DEFAULT_SYNC_TIMEOUT_S, { min: 1, max: 3600 });
    return ctx.companion.sync({
      device: optStr(params, "device"),
      scopes: list(params, "scopes"),
      timeoutSeconds: timeout,
    });
  },
};
