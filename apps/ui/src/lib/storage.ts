import { MAX_NICK_LENGTH, sanitizeDisplayText, type LinkParams } from "@ghostly/core";
import { isHiddenPlsEscrowProtocolMessage } from "@ghostly/browser/shared/plsEscrowFilter";
import type { ChatMessage, ChatSession } from "./types";
import type { ChosenMention } from "./parse/mentions";
import { forgetKeptReply } from "./keptReplies";
import { forgetKeptEdit } from "./keptEdits";

/**
 * The name a peer goes by in the sidebar and the chat header. It comes from
 * the peer, either as `_nick` or read back out of its "joined" message, so it
 * is cut and stripped of what could make it read as another contact.
 */
export function peerDisplayName(name: string | undefined): string | undefined {
  return name ? sanitizeDisplayText(name, MAX_NICK_LENGTH) : undefined;
}

/**
 * A chat's name on this side as the engine keeps one (`renameLink`): one line, invisible and direction-changing
 * characters gone, 48 characters at most. Undefined when nothing visible is left: the contact's own name shows.
 */
export function chatLabelOf(label: unknown): string | undefined {
  return typeof label === "string" ? sanitizeDisplayText(label.replace(/\s+/gu, " "), 48)?.replace(/ {2,}/g, " ") : undefined;
}

/**
 * A stored chat as parsed, its names read as they are written (`chatLabelOf`, `peerDisplayName`): a copy a restored
 * backup, an older app or another page wrote is shown as one this page wrote.
 */
function parseSession(raw: string): ChatSession {
  const session = JSON.parse(raw) as ChatSession;
  if (session && typeof session === "object") {
    if (session.label !== undefined) session.label = chatLabelOf(session.label);
    if (session.nick !== undefined) session.nick = peerDisplayName(typeof session.nick === "string" ? session.nick : undefined);
  }
  return session;
}

export const GHOST_NAMES = [
  "Casper", "Phantom", "Specter", "Shadow", "Wraith",
  "Spirit", "Poltergeist", "Banshee", "Shade", "Apparition",
  "Ghoul", "Spook", "Haunt", "Eidolon", "Revenant",
  "Wisp", "Vapor", "Mist", "Echo", "Whisper",
  "Glimmer", "Flicker", "Drift", "Haze", "Blur",
  "Enigma", "Mystery", "Riddle", "Puzzle", "Cipher",
  "Twilight", "Dusk", "Dawn", "Midnight", "Eclipse",
  "Frost", "Storm", "Thunder", "Lightning", "Tempest",
  "Raven", "Crow", "Owl", "Bat", "Wolf",
  "Onyx", "Obsidian", "Cobalt", "Slate", "Ash"
];

export function getRandomGhostName(): string {
  // Draw again past the largest multiple of the list length, so every name is equally likely.
  const limit = 2 ** 32 - (2 ** 32 % GHOST_NAMES.length);
  const draw = new Uint32Array(1);
  do crypto.getRandomValues(draw); while (draw[0]! >= limit);
  return GHOST_NAMES[draw[0]! % GHOST_NAMES.length];
}

let _profile = "";

export function setStorageProfile(profile: string): void {
  _profile = profile;
}

/** The local profile this app runs as (WISP 04). Empty: the default profile, the original namespace. */
export function getStorageProfile(): string {
  return _profile;
}

export function getPrefix(): string {
  return _profile ? `ghostly_${_profile}_` : "ghostly_";
}

/**
 * Whether a key with this app's prefix belongs to this profile. The default profile's prefix is also the
 * start of every other profile's, whose keys carry `<profile>_` after it; a chat's own id never has `_`.
 */
export function ownsKey(key: string): boolean {
  if (!key.startsWith(getPrefix())) return false;
  return !!_profile || ownsUnprefixed(key);
}
/**
 * `ownsKey` for a pass over every local key: the other storage spaces are read once for the pass. Read again for each
 * key, the first profile's pass read all of local storage once per key, seconds of a frozen page at a few thousand.
 */
export function keyOwner(): (key: string) => boolean {
  if (_profile) return ownsKey;
  const spaces = otherSpaces();
  return (key) => key.startsWith("ghostly_") && ownsUnprefixed(key, spaces);
}
/**
 * The switches of this device, not of a profile, kept under the first profile's prefix: they never go with one. Every
 * profile here reads them: Keep awake, Stay connected, the call's small window (CallOverlay: its choice, its place and
 * size, the self view's), the group call's (GroupCallView: its choice, its place and size) and the update notice
 * dismissed (UpdateContext).
 */
const DEVICE_KEYS = new Set([
  "ghostly_keep_awake", "ghostly_stay_connected",
  "ghostly_call_mini", "ghostly_call_window_box", "ghostly_call_self_view_box", "ghostly_update_dismissed",
  "ghostly_group_call_mini", "ghostly_group_call_window_box",
]);
// Never one of this device's switches: Clear all data of the first profile turned them off for every profile here, taking
// it back dropped them with its old copy's keys, and its backups and moves carried them (bug hunt, 2026-11-11).
const ownsUnprefixed = (key: string, spaces = otherSpaces()) => {
  const rest = key.slice("ghostly_".length);
  if (DEVICE_KEYS.has(key)) return false;
  if (OWN_PROFILE_SHAPED.has(key)) return true;
  return !PROFILE_KEY.test(rest) && !spaces.some((ns) => rest.startsWith(`${ns}_`));
};
/**
 * The first profile's own keys whose suffix starts as another profile's id would (10 letters or digits and `_`):
 * Identities' news seen (`identities_seen`). Clear all data of the first profile left it, with its links' and proofs'
 * ids, and its backups and moves left it out (bug hunt, 2026-11-12).
 */
const OWN_PROFILE_SHAPED = new Set(["ghostly_identities_seen"]);
/**
 * Which keys are the first profile's own in its original namespace (`ghostly_` with no other profile's id or space
 * after it), whichever profile or space this page runs as: one a handoff installed elsewhere leaves them behind.
 * Never one of this device's switches. The registry of profiles is the caller's to keep. For one pass over the keys,
 * as `keyOwner` is.
 */
export function originalKeyOwner(): (key: string) => boolean {
  const spaces = otherSpaces();
  return (key) => key.startsWith("ghostly_") && ownsUnprefixed(key, spaces);
}
/**
 * Other storage spaces in this storage area (Desktop's GHOSTLY_PROFILE, and their profiles): each keeps
 * its settings under `ghostly_<space>_app_settings`, so its keys are not the default profile's.
 */
function otherSpaces(): string[] {
  const spaces: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const match = /^ghostly_(.+)_app_settings$/.exec(localStorage.key(i) ?? "");
    if (match) spaces.push(match[1]);
  }
  return spaces;
}
/** What follows `ghostly_` in another profile's keys: its 10-character id and `_`. */
const PROFILE_KEY = /^[a-z0-9]{10}_/;

function getKey(sessionId: string): string {
  return `${getPrefix()}${sessionId}`;
}

/**
 * The key a chat's id is read from, or null for an id no chat has: a chat's id never has `_` (`isSessionKey`), and one
 * that has it (a chat address's `chat_folders`) names another of the profile's keys or, in the first profile, whose
 * prefix starts every other profile's, another profile's chat. `profiles` has no `_` but, in the first profile, names the
 * registry of profiles (`registryKey` in lib/profiles, not imported here: it would load lib/profiles with this module),
 * and a chat's id is never it (`newSessionId`).
 */
function readableKey(sessionId: string): string | null {
  return sessionId && sessionId !== "profiles" && !sessionId.includes("_") ? getKey(sessionId) : null;
}

/** Whether a stored key is one of this profile's chats: the prefix and the chat's id; a longer key is another profile's, or not a chat. */
export function isSessionKey(key: string | null | undefined): key is string {
  return !!key?.startsWith(getPrefix()) && !key.slice(getPrefix().length).includes("_");
}

/**
 * A call's lines a chat keeps in memory: its last ones; an older one goes from this device as a deleted message does
 * (`dropOldCallLines`).
 */
export const CALL_LINES = 200;

/** Whether `startSessionSync` is running on this page (`platform/sync.ts`). */
let syncActive = false;
export function setSessionSyncActive(active: boolean): void {
  syncActive = active;
}
export function isSessionSyncActive(): boolean {
  return syncActive;
}

/**
 * Keys (`<prefix><sessionId>`) whose chat history is owned by the GhostlyNode engine (IndexedDB / SQLite).
 * For an engine-backed chat, `localStorage` scrubs every message whose id is held by the engine (`engineMessageIds`)
 * while preserving rows that exist only on this page (call lines capped at `CALL_LINES`, plus any legacy pre-engine
 * rows); the page holds the full hydrated `ChatSession` in `engineSessions`. Standalone UI callers and tests without
 * `GhostlyNode` leave chats out of `engineBacked` and keep working directly against `localStorage`.
 */
const NO_PAGE_MESSAGES: ChatMessage[] = [];
const engineBacked = new Set<string>();
const engineMessageIds = new Map<string, Set<string>>();

interface EngineHeld {
  /** Exact raw JSON currently stored under `key` in `localStorage` (or `unsaved`). */
  metaRaw: string;
  /** The page-only rows (`!inEngine`) persisted in `metaRaw` (`messages`), in order. */
  storedMessages: ChatMessage[];
  /** Full in-memory session (`messages`, `older`, `lastSyncAt`, `lastReaction`, `identitySharedAt` included). */
  session: ChatSession;
}
const engineSessions = new Map<string, EngineHeld>();

/** Monotonic revision per `<prefix><sessionId>`, incremented whenever this page or another updates the session. */
let nextRevision = 1;
const revisions = new Map<string, number>();
function bumpRevision(key: string): number {
  const rev = nextRevision++;
  revisions.set(key, rev);
  return rev;
}
export function sessionRevision(sessionId: string): number {
  const key = readableKey(sessionId);
  return (key ? revisions.get(key) : undefined) ?? 0;
}

export function isEngineBacked(sessionId: string): boolean {
  const key = readableKey(sessionId);
  return !!key && engineBacked.has(key);
}

function sameDeletedIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [], right = b ?? [];
  return left.length === right.length && left.every((id, i) => id === right[i]);
}

function normalizedNames<T extends Pick<ChatSession, "label" | "nick">>(session: T): T {
  const label = session.label !== undefined ? chatLabelOf(session.label) : undefined;
  const nick = session.nick !== undefined ? peerDisplayName(typeof session.nick === "string" ? session.nick : undefined) : undefined;
  if (label === session.label && nick === session.nick) return session;
  const copy = { ...session };
  if (label !== undefined) copy.label = label; else delete copy.label;
  if (nick !== undefined) copy.nick = nick; else delete copy.nick;
  return copy;
}

function isAnswered(session: ChatSession): boolean {
  return !!(session.messages.length || session.older || session.lastSyncAt || session.nick);
}

/** Rows in `messages` that the engine does not hold (call lines and any legacy pre-engine rows). */
function pageOnlyMessages(messages: readonly ChatMessage[], ids: ReadonlySet<string> | undefined): ChatMessage[] {
  if (!ids || !ids.size) return messages.length ? messages.slice() : NO_PAGE_MESSAGES;
  let kept: ChatMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (!ids.has(m.id)) (kept ??= []).push(m);
  }
  return kept ?? NO_PAGE_MESSAGES;
}

function samePageOnlyMessages(a: readonly ChatMessage[], b: readonly ChatMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

/**
 * The record persisted in `localStorage` for an engine-backed chat: routing keys, labels, `deletedIds`, and only the
 * page-only rows (`pageOnly`) the engine does not keep, with zero engine-held messages or reaction snippets.
 */
function storedRecord(session: ChatSession, pageOnly: ChatMessage[]): ChatSession {
  const clean = normalizedNames(session);
  const answered = isAnswered(clean);
  const omitted = (clean.older ?? 0) + (clean.messages.length - pageOnly.length);
  return {
    id: clean.id,
    ...(clean.profile && { profile: clean.profile }),
    ...(clean.deliveryMode && { deliveryMode: clean.deliveryMode }),
    mySeedB64: clean.mySeedB64,
    peerPubKeyB64: clean.peerPubKeyB64,
    encKeyB64: clean.encKeyB64,
    ...(clean.participationSeedB64 && { participationSeedB64: clean.participationSeedB64 }),
    ...(clean.peerParticipationKeyB64 && { peerParticipationKeyB64: clean.peerParticipationKeyB64 }),
    ...(clean.viaLink && !answered && { viaLink: true as const }),
    messages: pageOnly,
    ...(pageOnly.length > 0 && omitted > 0 && { older: omitted }),
    createdAt: clean.createdAt,
    ...(clean.nick !== undefined && { nick: clean.nick }),
    ...(clean.nickSource && { nickSource: clean.nickSource }),
    ...(clean.label !== undefined && { label: clean.label }),
    ...(clean.continuedIn && { continuedIn: clean.continuedIn }),
    ...(clean.deletedIds?.length && { deletedIds: clean.deletedIds }),
  };
}

function sameMetadata(a: ChatSession, b: ChatSession): boolean {
  const aVia = !!(a.viaLink && !isAnswered(a));
  const bVia = !!(b.viaLink && !isAnswered(b));
  return a.id === b.id
    && a.profile === b.profile
    && a.deliveryMode === b.deliveryMode
    && a.mySeedB64 === b.mySeedB64
    && a.peerPubKeyB64 === b.peerPubKeyB64
    && a.encKeyB64 === b.encKeyB64
    && a.participationSeedB64 === b.participationSeedB64
    && a.peerParticipationKeyB64 === b.peerParticipationKeyB64
    && aVia === bVia
    && a.createdAt === b.createdAt
    && a.nick === b.nick
    && a.nickSource === b.nickSource
    && a.label === b.label
    && a.continuedIn === b.continuedIn
    && sameDeletedIds(a.deletedIds, b.deletedIds);
}

function sameStoredRecord(held: EngineHeld, next: ChatSession, nextPageOnly: ChatMessage[]): boolean {
  return sameMetadata(held.session, next) && samePageOnlyMessages(held.storedMessages, nextPageOnly);
}

/**
 * Reads an engine-backed chat from memory, reconciling any metadata or page-only row change written directly to
 * `localStorage` (for example by another extension tab) and evicting in-memory state if the session key was removed.
 */
function loadEngineSession(key: string): ChatSession | null {
  let raw: string | null;
  try {
    raw = readKey(key);
  } catch {
    return engineSessions.get(key)?.session ?? null;
  }
  if (!raw) {
    if (engineSessions.has(key)) {
      engineBacked.delete(key);
      engineSessions.delete(key);
      engineMessageIds.delete(key);
    }
    shownCache.delete(key);
    shownBefore.delete(key);
    return null;
  }
  const held = engineSessions.get(key);
  if (held && held.metaRaw === raw) return held.session;
  let parsed: ChatSession;
  try {
    parsed = parseSession(raw);
  } catch {
    return held?.session ?? null;
  }
  const ids = engineMessageIds.get(key);
  if (!held) {
    const pageOnly = pageOnlyMessages(parsed.messages, ids);
    engineSessions.set(key, { metaRaw: raw, storedMessages: pageOnly, session: parsed });
    bumpRevision(key);
    return parsed;
  }
  const deleted = parsed.deletedIds?.length ? new Set(parsed.deletedIds) : undefined;
  const nextPageOnly = (parsed.messages ?? []).filter((m) => !deleted?.has(m.id) && !ids?.has(m.id));
  const storedMessages = nextPageOnly.length ? nextPageOnly : NO_PAGE_MESSAGES;
  let messages: ChatMessage[];
  if (!deleted && samePageOnlyMessages(held.storedMessages, storedMessages)) {
    messages = held.session.messages;
  } else {
    const engineOnly = held.session.messages.filter((m) => !!ids?.has(m.id) && !deleted?.has(m.id));
    messages = storedMessages.length
      ? [...engineOnly, ...storedMessages].sort((a, b) => a.timestamp - b.timestamp)
      : engineOnly;
  }
  const merged: ChatSession = {
    ...held.session,
    profile: parsed.profile,
    deliveryMode: parsed.deliveryMode,
    nick: parsed.nick,
    nickSource: parsed.nickSource,
    label: parsed.label,
    continuedIn: parsed.continuedIn,
    deletedIds: parsed.deletedIds,
    ...(parsed.viaLink ? { viaLink: true as const } : {}),
    messages,
  };
  if (!parsed.viaLink) delete merged.viaLink;
  if (parsed.nick === undefined) delete merged.nick;
  if (!parsed.nickSource) delete merged.nickSource;
  if (parsed.label === undefined) delete merged.label;
  if (!parsed.continuedIn) delete merged.continuedIn;
  if (!parsed.deletedIds?.length) delete merged.deletedIds;
  engineSessions.set(key, { metaRaw: raw, storedMessages, session: merged });
  bumpRevision(key);
  return merged;
}

function needsRecordScrub(session: ChatSession, pageOnly: readonly ChatMessage[]): boolean {
  return session.messages.length !== pageOnly.length
    || session.lastSyncAt !== undefined
    || session.identitySharedAt !== undefined
    || session.lastReaction !== undefined
    || (pageOnly.length === 0 && session.older !== undefined)
    || (!!session.viaLink && isAnswered(session));
}

/**
 * Records message ids held by the engine (`platform/sync.ts`), marks `sessionId` as engine-backed, and scrubs only
 * engine-held message rows and legacy transient fields from `localStorage` while preserving every page-only row (call
 * lines up to `CALL_LINES` and any legacy pre-engine rows).
 */
export function setEngineMessages(sessionId: string, ids?: Iterable<string>): ChatSession | null {
  const key = readableKey(sessionId);
  if (!key) return null;
  let known = engineMessageIds.get(key);
  let addedAny = false;
  if (ids) {
    if (!known) {
      known = new Set(ids);
      engineMessageIds.set(key, known);
      addedAny = known.size > 0;
    } else {
      for (const id of ids) {
        if (!known.has(id)) {
          known.add(id);
          addedAny = true;
        }
      }
    }
  }
  if (engineBacked.has(key)) {
    const existing = loadEngineSession(key);
    if (existing) {
      const held = engineSessions.get(key);
      if (addedAny && held && known && held.storedMessages.some((m) => known!.has(m.id))) {
        const pageOnly = pageOnlyMessages(held.session.messages, known);
        const metaRaw = JSON.stringify(storedRecord(held.session, pageOnly));
        if (held.metaRaw !== metaRaw) writeKey(key, metaRaw);
        const storedRaw = readKey(key) ?? metaRaw;
        engineSessions.set(key, { metaRaw: storedRaw, storedMessages: pageOnly, session: held.session });
        bumpRevision(key);
      }
      return existing;
    }
  }
  let raw: string | null;
  try {
    raw = readKey(key);
  } catch {
    engineBacked.add(key);
    return null;
  }
  if (!raw) {
    engineBacked.add(key);
    return null;
  }
  let initial: ChatSession;
  try {
    const cached = shownCache.get(key);
    initial = cached?.raw === raw ? { ...cached.session, messages: cached.session.messages.slice() } : parseSession(raw);
  } catch {
    return null;
  }
  shownCache.delete(key);
  shownBefore.delete(key);
  engineBacked.add(key);
  const trimmedCalls = dropOldCallLines(initial);
  const pageOnly = pageOnlyMessages(initial.messages, known);
  let storedRaw = raw;
  if (trimmedCalls || needsRecordScrub(initial, pageOnly)) {
    const metaRaw = JSON.stringify(storedRecord(initial, pageOnly));
    if (raw !== metaRaw) {
      writeKey(key, metaRaw);
    }
    storedRaw = readKey(key) ?? metaRaw;
  }
  const heldSession: ChatSession = { ...initial, messages: initial.messages.slice() };
  engineSessions.set(key, { metaRaw: storedRaw, storedMessages: pageOnly, session: heldSession });
  bumpRevision(key);
  return heldSession;
}

/**
 * The rows an engine-backed chat's `localStorage` record still keeps: those the engine was not seen to hold (call lines,
 * rows mirrored there before the engine kept the chat). None for a chat the engine does not back.
 */
export function storedPageRows(sessionId: string): readonly ChatMessage[] {
  const key = readableKey(sessionId);
  return (key && engineBacked.has(key) && engineSessions.get(key)?.storedMessages) || NO_PAGE_MESSAGES;
}

export function markEngineSession(sessionId: string, ids?: Iterable<string>): ChatSession | null {
  return setEngineMessages(sessionId, ids);
}

/**
 * What this page wrote that localStorage refused (full: another profile's chats on the same origin, or this one's many),
 * by key: a chat's session, its read count. Read back from here before localStorage, so the chat list and the chat show
 * what the mirror put in (the engine keeps it, and the contact was told it was delivered) and my sends turn delivered.
 * Gone with the page: after a reload the engine's copy brings the rows back the same way. A write that succeeds later
 * takes its key out.
 */
const unsaved = new Map<string, string>();

/**
 * Writes this page made to its chats' keys (a session stored, refused or removed), counted: the session sync tells by it
 * that no chat was stored since it last read them all, without reading them all again (`platform/sync.ts`). Another
 * page's writes are not counted: their `storage` event has the sync read them.
 */
let chatWrites = 0;
export function sessionWrites(): number {
  return chatWrites;
}

/**
 * Chats this page stored under a key no chat had (as `chatKeys` last read them) or removed, counted: what the chats'
 * keys read once (`sessionIdsByPeer`) can be kept for while it stays the same, a message stored in a chat that has its
 * key changing nothing of them. Another page's are not counted: its `storage` event says so.
 */
let chatKeyWrites = 0;
export function chatKeyChanges(): number {
  return chatKeyWrites;
}

/** A key as this page last wrote it: what localStorage refused to take, or what it holds. */
function readKey(key: string): string | null {
  return unsaved.get(key) ?? localStorage.getItem(key);
}

/** Writes a key, or keeps it in this page when localStorage refuses it (`unsaved`). Whether localStorage took it. */
function writeKey(key: string, value: string): boolean {
  const held = unsaved.size > 0;
  if (isSessionKey(key)) {
    chatWrites++;
    if (!contacts.has(key)) chatKeyWrites++;
  }
  try {
    localStorage.setItem(key, value);
    unsaved.delete(key);
    return true;
  } catch {
    unsaved.set(key, value);
    return false;
  } finally {
    if (held !== unsaved.size > 0) tellUnsaved();
  }
}

function forgetKey(key: string): void {
  if (isSessionKey(key)) {
    chatWrites++;
    chatKeyWrites++;
  }
  if (unsaved.delete(key) && !unsaved.size) tellUnsaved();
  shownBefore.delete(key);
  localStorage.removeItem(key);
}

/**
 * Writes again what this page holds (`unsaved`), once room may have been made: a chat or profile deleted here, or in
 * another page of this origin (its `storage` event), or the person back on the page. What still does not fit stays held.
 */
export function retryUnsaved(): void {
  if (!unsaved.size) return;
  for (const [key, value] of [...unsaved]) {
    try {
      localStorage.setItem(key, value);
      unsaved.delete(key);
      if (isSessionKey(key)) chatWrites++;
    } catch {
      // still no room for it
    }
  }
  if (!unsaved.size) tellUnsaved();
}

/**
 * Drops what this page holds (`unsaved`) of the keys `owns` takes, as Clear all data removes them: a later
 * `retryUnsaved` would write them back before the reload.
 */
export function forgetUnsaved(owns: (key: string) => boolean): void {
  const held = unsaved.size > 0;
  for (const key of [...unsaved.keys()]) if (owns(key)) unsaved.delete(key);
  if (held && !unsaved.size) tellUnsaved();
}

/** While this page holds something, room made elsewhere is tried at once (`retryUnsaved`). */
function watchForRoom(on: boolean): void {
  if (typeof window === "undefined") return;
  for (const event of ["storage", "focus"]) {
    if (on) window.addEventListener(event, retryUnsaved);
    else window.removeEventListener(event, retryUnsaved);
  }
}

/**
 * Whether this page holds something localStorage refused: storage is full, and what came since is shown but gone at a
 * reload until the engine brings it back (the storage-full notice, `StorageFullBanner`).
 */
export function holdsUnsaved(): boolean {
  return unsaved.size > 0;
}

const unsavedListeners = new Set<() => void>();
/** Told when `holdsUnsaved` changes. */
export function onUnsavedChange(listener: () => void): () => void {
  unsavedListeners.add(listener);
  return () => void unsavedListeners.delete(listener);
}
function tellUnsaved(): void {
  watchForRoom(unsaved.size > 0);
  // A write may come while a component draws: the notice draws again after it.
  queueMicrotask(() => { for (const listener of unsavedListeners) listener(); });
}

/**
 * False when localStorage did not take the session (full, or unavailable): this page holds it (`unsaved`) until a
 * later write fits. For an engine-backed chat, only lightweight metadata and page-only rows (`!inEngine`: call lines
 * capped at `CALL_LINES` and any legacy pre-engine rows) ever reach localStorage; engine-backed message arrivals,
 * edits, reactions, and delivery updates touch only `engineSessions` in memory.
 */
export function saveSession(session: ChatSession): boolean {
  const key = getKey(session.id);
  if (engineSessions.has(key)) {
    let existingRaw: string | null;
    try { existingRaw = readKey(key); } catch { existingRaw = engineSessions.get(key)?.metaRaw ?? null; }
    if (existingRaw === null) {
      engineBacked.delete(key);
      engineSessions.delete(key);
      engineMessageIds.delete(key);
    }
  }
  if (engineBacked.has(key)) {
    const clean = normalizedNames(session);
    const next: ChatSession = { ...clean, messages: clean.messages.slice() };
    if (!next.older) delete next.older;
    const nextPageOnly = pageOnlyMessages(next.messages, engineMessageIds.get(key));
    let currentRaw: string | null;
    try { currentRaw = readKey(key); } catch { currentRaw = null; }
    const held = engineSessions.get(key);
    if (currentRaw !== null && held && currentRaw === held.metaRaw && !unsaved.has(key) && sameStoredRecord(held, next, nextPageOnly)) {
      chatWrites++;
      engineSessions.set(key, { metaRaw: held.metaRaw, storedMessages: held.storedMessages, session: next });
      bumpRevision(key);
      return true;
    }
    let metaRaw: string;
    try {
      metaRaw = JSON.stringify(storedRecord(next, nextPageOnly));
      if (!unsaved.has(key) && localStorage.getItem(key) === metaRaw) {
        chatWrites++;
        engineSessions.set(key, { metaRaw, storedMessages: nextPageOnly, session: next });
        bumpRevision(key);
        return true;
      }
    } catch {
      engineSessions.set(key, { metaRaw: held?.metaRaw ?? "", storedMessages: nextPageOnly, session: next });
      bumpRevision(key);
      return true;
    }
    const ok = writeKey(key, metaRaw);
    let storedRaw = metaRaw;
    try { storedRaw = readKey(key) ?? metaRaw; } catch { /* ignore */ }
    engineSessions.set(key, { metaRaw: storedRaw, storedMessages: nextPageOnly, session: next });
    bumpRevision(key);
    return ok;
  }

  let raw: string;
  try {
    raw = JSON.stringify(session);
    if (!unsaved.has(key) && localStorage.getItem(key) === raw) return true;
  } catch {
    return true;
  }
  const ok = writeKey(key, raw);
  bumpRevision(key);
  return ok;
}

/** A session as stored, unparsed: to tell cheaply whether its metadata in localStorage changed. */
export function storedSession(sessionId: string): string | null {
  const key = readableKey(sessionId);
  if (!key) return null;
  try {
    return readKey(key);
  } catch {
    return null;
  }
}

function loadStored(sessionId: string): ChatSession | null {
  const key = readableKey(sessionId);
  if (!key) return null;
  try {
    const raw = readKey(key);
    if (!raw) return null;
    return parseSession(raw);
  } catch {
    return null;
  }
}

/** A chat's session, with its whole history as this page knows it (a fresh copy safe for callers to update and save). */
export function loadSession(sessionId: string): ChatSession | null {
  const key = readableKey(sessionId);
  if (!key) return null;
  if (engineBacked.has(key)) {
    const held = loadEngineSession(key);
    return held ? { ...held, messages: held.messages.slice() } : null;
  }
  return loadStored(sessionId);
}

/**
 * How many deleted ids a chat remembers. They only keep what the peer is still
 * republishing from coming back, so the oldest ones can go.
 */
const MAX_DELETED_IDS = 500;

export function addMessage(
  sessionId: string,
  message: ChatMessage,
): ChatSession | null {
  return addMessages(sessionId, [message]);
}

/**
 * `addMessage` for many at once: the session is read and written once, however many there are (a long history
 * coming in from the peer). Ones it has, or that were deleted here, are skipped.
 */
export function addMessages(
  sessionId: string,
  messages: readonly ChatMessage[],
  /** These bring back every message its stored copy left out (the engine's whole history): the list is whole again. */
  complete = false,
  /**
   * The session as it is stored now, read already (the mirror's, `platform/sync.ts`): not read again, which in a chat of
   * thousands is a parse and a merge of all of them. Its list is not changed in place.
   */
  held?: ChatSession,
  /** Initial hydration from the engine at page start: sets `lastSyncAt` from the history's own timestamps, not `Date.now()`. */
  initial = false,
): ChatSession | null {
  const session = held ? { ...held, messages: held.messages.slice() } : loadSession(sessionId);
  if (!session) return null;
  if (complete) delete session.older;

  // The ones it lacks, each id once: looked for among the session's rows by the few ids that came, not by a set of every
  // id it holds (a message arriving in a chat of thousands was a set of all of them, for one row).
  const deleted = new Set(session.deletedIds);
  const wanted = new Map<string, ChatMessage>();
  for (const m of messages) if (!deleted.has(m.id) && !wanted.has(m.id)) wanted.set(m.id, m);
  for (let i = session.messages.length - 1; i >= 0 && wanted.size; i--) wanted.delete(session.messages[i]!.id);
  const fresh = [...wanted.values()];
  if (!fresh.length) {
    if (complete && held?.older) saveSession(session);
    return session;
  }

  // A history made whole again (after a reload) brings back older messages, not new ones: the chat keeps its place and
  // time in the list unless one of them is newer than what it had.
  const newest = session.messages[session.messages.length - 1]?.timestamp ?? 0;
  // The common arrival: each one at or after the last, in order. Put after the others, they are where a (stable) sort
  // would put them, and none sorts in among the read ones: no pass over the whole history for either.
  const appended = fresh.every((m, i) => m.timestamp >= (i ? fresh[i - 1]!.timestamp : newest));
  session.messages.push(...fresh);
  if (!appended) session.messages.sort((a, b) => a.timestamp - b.timestamp);
  if (initial) {
    const latest = session.messages[session.messages.length - 1]?.timestamp ?? 0;
    if (latest > (session.lastSyncAt ?? 0)) session.lastSyncAt = latest;
  } else if (!complete || fresh.some((m) => m.timestamp > newest)) {
    session.lastSyncAt = Date.now();
  }
  // Unread is "messages since the last read one". A contact's message written before one already read here (it was
  // held up on its way: a resend once the chat is back, the DHT) sorts in among the read ones, and would never be
  // counted: the count starts again from it. Not for a history hydrated after a reload: that was read.
  if (!complete && !initial && !appended) {
    const older = session.older ?? 0;
    const read = getLastReadCount(sessionId) - older;
    const added = new Set(fresh);
    let had = session.messages.length - 1;
    while (had >= 0 && added.has(session.messages[had]!)) had--;
    const late = session.messages.findIndex((m, i) => i < read && i < had && added.has(m) && countsAsUnread(m));
    if (late >= 0) setReadCount(sessionId, older + late);
  }

  for (const message of fresh) {
    if ((message.sender === "peer" || message.sender === "system") && message.id.startsWith("peer_")) {
      // Named by the words of the chat's joined line only (`systemEvent`): a message of theirs in those words names nobody.
      const joinMatch = message.nick || message.systemEvent?.type !== "join" ? null : message.text.match(/^👋 (.+) joined$/);
      const nick = peerDisplayName(message.nick ?? joinMatch?.[1]);
      if (nick && session.nickSource !== "profile") session.nick = nick;
    }
  }

  dropOldCallLines(session);
  saveSession(session);
  return session;
}

/**
 * Takes out of a session the call lines older than its last `CALL_LINES`, and their places in the unread count as
 * `deleteMessage` does. All of them are in its list: the stored copy never leaves one out.
 */
function dropOldCallLines(session: ChatSession): boolean {
  let drop = -CALL_LINES;
  for (const m of session.messages) if (m.callEvent) drop++;
  if (drop <= 0) return false;
  const older = session.older ?? 0;
  const lastRead = getLastReadCount(session.id);
  let read = lastRead;
  session.messages = session.messages.filter((m, i) => {
    if (!m.callEvent || drop <= 0) return true;
    drop--;
    if (older + i < lastRead) read--;
    return false;
  });
  if (read !== lastRead) setReadCount(session.id, read);
  return true;
}

/**
 * Forgets one message on this device. The contact keeps their copy: nothing is
 * sent, and what the peer already published stays published until it expires.
 */
export function deleteMessage(
  sessionId: string,
  messageId: string,
  /**
   * The session as it is stored now, read already (the mirror's, `platform/sync.ts`), as `addMessages` takes it. Without
   * it, the chat as the page's cache holds it (`loadShownSession`): one gone already (the mirror took it out when the
   * engine told of its removal) costs no parse and merge of a chat of thousands. Neither is changed in place.
   */
  held?: ChatSession,
): ChatSession | null {
  return deleteMessages(sessionId, [messageId], held);
}

/**
 * Forgets several messages on this device at once (`deleteMessage`), the chat written once: removals the engine told in
 * one tick. Null when none of them is in the chat.
 */
export function deleteMessages(sessionId: string, messageIds: readonly string[], held?: ChatSession): ChatSession | null {
  const shown = held ?? loadShownSession(sessionId);
  if (!shown) return null;

  const ids = new Set(messageIds);
  // Unread is "messages since the last read one": a read message that goes
  // takes its place in that count with it, or every later one reads as unread.
  const lastRead = getLastReadCount(sessionId);
  const older = shown.older ?? 0;
  const removed: string[] = [];
  let readGone = 0;
  const messages = shown.messages.filter((m, i) => {
    if (!ids.has(m.id)) return true;
    removed.push(m.id);
    if (older + i < lastRead) readGone++;
    return false;
  });
  if (!removed.length) return null;

  const session = { ...shown, messages };
  session.deletedIds = [...(session.deletedIds ?? []), ...removed].slice(-MAX_DELETED_IDS);
  saveSession(session);
  setReadCount(sessionId, Math.min(lastRead - readGone, (session.older ?? 0) + session.messages.length));
  return session;
}

/**
 * The chats deleted on this page, by the contact's link key. Session sync gives a link with no chat 15 s before it
 * drops it (a chat the engine just made may not be mirrored yet); a chat the person deleted is not one of those, so
 * its link goes at once and the app stops answering for it (receipts included).
 */
const deletedPeers = new Set<string>();
export function wasDeleted(peerPubKeyB64: string): boolean {
  return deletedPeers.has(peerPubKeyB64);
}

export function deleteSession(sessionId: string): void {
  // The name and photo chosen for the contact (identities/contactFace.ts) go with their last chat.
  const peer = loadSession(sessionId)?.peerPubKeyB64;
  if (peer) deletedPeers.add(peer);
  const lastOfPeer = !!peer && !listSessions().some(s => s.id !== sessionId && s.peerPubKeyB64 === peer);
  const sessionKey = getKey(sessionId);
  engineBacked.delete(sessionKey);
  engineSessions.delete(sessionKey);
  engineMessageIds.delete(sessionKey);
  revisions.delete(sessionKey);
  // A draft typed in its last moments is not written back after it.
  unsavedDrafts.delete(sessionId);
  // Nor the message its composer answered or the edit open in it (lib/keptReplies.ts, lib/keptEdits.ts), kept beside it
  // while the app runs.
  forgetKeptReply(sessionId);
  forgetKeptEdit(sessionId);
  for (const key of [
    // So do the card and network tab the payment sheet last used with them (lib/chatPayments.ts), kept by their key.
    ...(lastOfPeer ? [`${getPrefix()}face_${peer}`, `${getPrefix()}payment_rail_${peer}`, `${getPrefix()}payment_network_${peer}`] : []),
    sessionKey,
    `${getPrefix()}read_${sessionId}`,
    `${getPrefix()}read_id_${sessionId}`,
    `${getPrefix()}read_at_${sessionId}`,
    `${getPrefix()}unread_${sessionId}`,
    `${getPrefix()}invite_${sessionId}`,
    `${getPrefix()}pin_${sessionId}`,
    `${getPrefix()}mute_${sessionId}`,
    `${getPrefix()}mute_mentions_${sessionId}`,
    `${getPrefix()}translate_${sessionId}`,
    // Translate what I send (lib/chatTranslateSend.ts).
    `${getPrefix()}translate_send_${sessionId}`,
    // The chat's language, when it was set by hand (lib/chatLanguage.ts).
    `${getPrefix()}translate_lang_${sessionId}`,
    `${getPrefix()}draft_${sessionId}`,
    // The originals of what I sent translated (lib/sentOriginals.ts).
    `${getPrefix()}sent_originals_${sessionId}`,
    joinKey(sessionId),
    LEGACY_JOIN_PREFIX + sessionId,
  ]) {
    try {
      forgetKey(key);
    } catch {
      // ignore
    }
  }
  const order = storedPinOrder();
  if (order.includes(sessionId)) writePinOrder(order.filter(id => id !== sessionId));
  // The room it made may fit what this page held.
  retryUnsaved();
}

/**
 * Only the chats. Settings, call window preferences and the record of settled
 * payments share the `ghostly_` prefix and must survive this.
 */
export function deleteAllSessions(): void {
  for (const session of listSessions()) deleteSession(session.id);
}

/**
 * Drafts typed and not written yet (the composer writes after a pause in the typing): each one's write, run once, then
 * or on demand. A draft written or cleared meanwhile (sent, its chat deleted, its group left) drops its pending write,
 * so a cleared draft is never written back.
 */
const unsavedDrafts = new Map<string, () => void>();
export function setSessionDraftLater(id: string, write: () => void): void {
  unsavedDrafts.set(id, write);
}
/** The draft's pending write, now (the pause over, the page going, the chat closed). */
export function flushSessionDraft(id: string): void {
  const write = unsavedDrafts.get(id);
  if (!write) return;
  unsavedDrafts.delete(id);
  write();
}

export function getSessionDraft(id: string): string {
  flushSessionDraft(id);
  try { return localStorage.getItem(`${getPrefix()}draft_${id}`) ?? ""; } catch { return ""; }
}
/**
 * `mentions`: the members picked with @ in a group's draft, kept beside its words so a chat opened again still names
 * them (each is checked against the words when sent). Written with the words, so a draft cleared clears them too.
 */
export function setSessionDraft(id: string, text: string, mentions: readonly ChosenMention[] = []): void {
  unsavedDrafts.delete(id);
  try { const key=`${getPrefix()}draft_${id}`; if(text) localStorage.setItem(key,text); else localStorage.removeItem(key); } catch { /* Keep the in-memory draft if storage is unavailable. */ }
  try {
    const key = `${getPrefix()}draft_mentions_${id}`;
    if (text && mentions.length) localStorage.setItem(key, JSON.stringify(mentions)); else localStorage.removeItem(key);
  } catch { /* The words are kept without them. */ }
}
export function getSessionDraftMentions(id: string): ChosenMention[] {
  flushSessionDraft(id);
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(`${getPrefix()}draft_mentions_${id}`) ?? "[]");
    return Array.isArray(kept) ? kept.filter((m): m is ChosenMention => typeof m?.key === "string" && typeof m.label === "string" && (m.at === undefined || Number.isInteger(m.at))) : [];
  } catch { return []; }
}

export function isSessionPinned(sessionId: string): boolean {
  return localStorage.getItem(`${getPrefix()}pin_${sessionId}`) === "1";
}

/*
 * The order of the pinned chats, as the person put them: one list of ids per profile, the first at the top of the chat
 * list. An id is a chat's (a group's would be `group:<id>`, as the mute store names it), so the same list can hold
 * every chat the day the whole list is ordered by hand. The pin itself stays the `pin_<id>` flag; the list only says
 * where a pinned chat goes. A pinned chat the list does not name (pinned before the list existed, or restored from an
 * older backup) comes after the named ones, the latest first, as all pinned chats were ordered before.
 */
const pinOrderKey = () => `${getPrefix()}pin_order`;

function storedPinOrder(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(pinOrderKey()) ?? "[]");
    return Array.isArray(stored) ? [...new Set(stored.filter((id): id is string => typeof id === "string"))] : [];
  } catch { return []; }
}

function writePinOrder(order: readonly string[]): void {
  try {
    if (order.length) localStorage.setItem(pinOrderKey(), JSON.stringify(order));
    else localStorage.removeItem(pinOrderKey());
  } catch { /* storage unavailable: the pins fall back to the latest first */ }
}

/**
 * The pinned ids in the order they are shown: those the stored order names, as it names them, then the rest as
 * `pinned` gives them. Ids the stored order names that are not pinned (any more) are left out.
 */
export function orderPinned(stored: readonly string[], pinned: readonly string[]): string[] {
  const set = new Set(pinned);
  const listed = [...new Set(stored)].filter(id => set.has(id));
  const known = new Set(listed);
  return [...listed, ...pinned.filter(id => !known.has(id))];
}

/** `order` with `id` moved to `index` (past either end is that end); the same array when nothing moves. */
export function moveInOrder(order: readonly string[], id: string, index: number): readonly string[] {
  const from = order.indexOf(id);
  const to = Math.max(0, Math.min(order.length - 1, Math.trunc(index)));
  if (from < 0 || from === to) return order;
  const next = order.filter(other => other !== id);
  next.splice(to, 0, id);
  return next;
}

/** This profile's pinned chats, top first. Only a pinned chat the stored order does not name is read (for its time). */
export function pinnedOrder(): string[] {
  const start = `${getPrefix()}pin_`;
  const pinned: string[] = [], owns = keyOwner();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(start) || key === pinOrderKey() || !owns(key) || localStorage.getItem(key) !== "1") continue;
    const id = key.slice(start.length);
    if (localStorage.getItem(getKey(id)) !== null) pinned.push(id);
  }
  const stored = storedPinOrder();
  const named = new Set(stored);
  const time = (id: string) => { const session = loadSession(id); return session ? session.lastSyncAt ?? session.createdAt : 0; };
  const unlisted = pinned.filter(id => !named.has(id)).map(id => ({ id, at: time(id) })).sort((a, b) => b.at - a.at).map(p => p.id);
  return orderPinned(stored, [...pinned.filter(id => named.has(id)), ...unlisted]);
}

/** A place among the pinned chats: `index` from 0, the top. */
export interface PinnedPlace { index: number; count: number }

/** Pins a chat, at the top of the pinned ones, or unpins it. */
export function setSessionPinned(sessionId: string, pinned: boolean): void {
  if (!loadSession(sessionId)) return;
  const order = pinnedOrder().filter(id => id !== sessionId);
  const key = `${getPrefix()}pin_${sessionId}`;
  if (pinned) localStorage.setItem(key, "1");
  else localStorage.removeItem(key);
  writePinOrder(pinned ? [sessionId, ...order] : order);
  window.dispatchEvent(new Event("session-updated"));
}

/**
 * Moves a pinned chat to `index` among the pinned ones (0 is the top; past either end is that end). Its new place, or
 * undefined when it is not pinned or already there.
 */
export function movePinnedTo(sessionId: string, index: number): PinnedPlace | undefined {
  const order = pinnedOrder();
  const next = moveInOrder(order, sessionId, index);
  if (next === order) return undefined;
  writePinOrder(next);
  window.dispatchEvent(new Event("session-updated"));
  return { index: next.indexOf(sessionId), count: next.length };
}

/**
 * Sessions already parsed, by key, with the text each was parsed from (`listSessions`). Whoever keeps one owns its
 * sessions: one changed in place must be saved, or dropped from the cache.
 */
export type SessionCache = Map<string, { raw: string; session: ChatSession; whole?: { list: ChatMessage[]; session: ChatSession } }>;

/** The keys chats are stored under, with those only this page holds (a chat made while localStorage was full). */
function sessionKeys(): string[] {
  const keys = new Set<string | null>([...unsaved.keys()]);
  for (let i = 0; i < localStorage.length; i++) keys.add(localStorage.key(i));
  return [...keys].filter(isSessionKey);
}

/**
 * The sessions as this page last read them for the chat list, the app's badge, the session sync and the open chat: each
 * reads them on every `session-updated` (and every few seconds), and a chat whose stored text changed (a message came)
 * is parsed, and merged with the messages its stored copy leaves out, once for all of them. None changes one in place.
 */
const shownCache: SessionCache = new Map();

/** Every chat, as `listSessions` reads them, through the page's one cache (`shownCache`). Not to be changed in place. */
export function listShownSessions(): ChatSession[] {
  return listSessions(shownCache);
}

/** A chat's session through the page's one cache: as stored (`parsed`), and with its whole history (`session`). */
function readShown(sessionId: string): { parsed: ChatSession; session: ChatSession } | null {
  const key = readableKey(sessionId);
  if (!key) return null;
  if (engineBacked.has(key)) {
    const session = loadEngineSession(key);
    return session ? { parsed: session, session } : null;
  }
  try {
    const raw = readKey(key);
    return raw ? readThrough(key, raw, shownCache) : null;
  } catch {
    return null;
  }
}

/** A chat's session as `loadSession` reads it, through the page's one cache (`shownCache`). Not to be changed in place. */
export function loadShownSession(sessionId: string): ChatSession | null {
  return readShown(sessionId)?.session ?? null;
}

/**
 * Per key, the session the page's one cache last parsed: kept when the chat is forgotten (`forgetShownSession`), so the
 * read that follows still hands out the rows it reads the same as the same objects (`keepRows`).
 */
const shownBefore = new Map<string, ChatSession>();

/** Reads a chat again from what is stored next time it is asked for (one this page just wrote, or meant to). */
export function forgetShownSession(sessionId: string): void {
  const key = getKey(sessionId);
  const hit = shownCache.get(key);
  if (hit) shownBefore.set(key, hit.session);
  shownCache.delete(key);
}

/** Each row a stored copy was parsed into, with the text it was parsed from (`keepRows`). */
const rowTexts = new WeakMap<ChatMessage, string>();

/**
 * A stored copy parsed again in standalone mode, with the rows it read the same as the copy before as the objects that
 * copy handed out: the open chat's walks (lib/chatRows) tell the rows that did not change by their object. A row is
 * kept by the text it was parsed from, so one changed in place since is not.
 */
function keepRows(session: ChatSession, before: ChatSession | undefined): ChatSession {
  const rows = session?.messages;
  if (!Array.isArray(rows)) return session;
  const old = before?.messages?.length ? new Map(before.messages.map((m) => [m.id, m])) : undefined;
  for (let i = 0; i < rows.length; i++) {
    const text = JSON.stringify(rows[i]);
    const kept = old?.get(rows[i]?.id);
    if (kept && rowTexts.get(kept) === text) rows[i] = kept;
    else if (rows[i] && typeof rows[i] === "object") rowTexts.set(rows[i], text);
  }
  return session;
}

/**
 * A standalone session stored as `raw`, parsed only when its stored text changed, and the same object while it did not.
 */
function readThrough(key: string, raw: string, cache?: SessionCache): { parsed: ChatSession; session: ChatSession } {
  const hit = cache?.get(key);
  const before = cache === shownCache ? shownBefore.get(key) : undefined;
  if (before) shownBefore.delete(key);
  const parsed = hit?.raw === raw ? hit.session : keepRows(parseSession(raw), hit?.session ?? before);
  if (cache && hit?.session !== parsed) cache.set(key, { raw, session: parsed });
  return { parsed, session: parsed };
}

/** Every chat, pinned first, then the latest first. With a cache, only a session whose stored text changed is parsed. */
export function listSessions(cache?: SessionCache): ChatSession[] {
  const sessions: ChatSession[] = [];
  const seen = new Set<string>();
  for (const key of sessionKeys()) {
    try {
      let session: ChatSession | null;
      if (engineBacked.has(key)) {
        const held = loadEngineSession(key);
        if (!held) continue;
        session = cache ? held : { ...held, messages: held.messages.slice() };
      } else {
        const raw = readKey(key);
        if (!raw) continue;
        ({ session } = readThrough(key, raw, cache));
        seen.add(key);
      }
      if (session.id && session.mySeedB64 && session.peerPubKeyB64 && session.encKeyB64) {
        sessions.push(session);
      }
    } catch {
      continue;
    }
  }
  if (cache) for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
  // A pinned chat's rank is its place in the stored order; one the order does not name comes after those, by its time.
  const place = new Map(storedPinOrder().map((id, index) => [id, index]));
  const rank = new Map(sessions.map(s => [s.id, isSessionPinned(s.id) ? place.get(s.id) ?? Infinity : undefined]));
  sessions.sort((a, b) => {
    const aRank = rank.get(a.id), bRank = rank.get(b.id);
    if ((aRank === undefined) !== (bRank === undefined)) return aRank === undefined ? 1 : -1;
    if (aRank !== undefined && bRank !== undefined && aRank !== bRank) return aRank - bRank;
    const aTime = a.lastSyncAt ?? a.createdAt;
    const bTime = b.lastSyncAt ?? b.createdAt;
    return bTime - aTime;
  });
  return sessions;
}

/** A chat's key, its id, its contact's key and my seed in it. None changes while the chat is stored under that key. */
type ChatKeys = { key: string; id: string; peer: string; seed: string };
/** Per chat's key, read once. */
const contacts = new Map<string, ChatKeys>();

/**
 * Every chat's keys, as `listSessions()` counts chats, without reading any chat's messages: each chat's stored copy is
 * parsed once, the first time it is looked through, and a long chat's whole history is never merged in.
 */
function chatKeys(): ChatKeys[] {
  const all: ChatKeys[] = [];
  const seen = new Set<string>();
  for (const key of sessionKeys()) {
    seen.add(key);
    const contact = contactOf(key);
    if (contact) all.push(contact);
  }
  for (const key of contacts.keys()) if (!seen.has(key)) contacts.delete(key);
  return all;
}

/** The keys of the chat stored under `key`, parsed the first time they are asked for. */
function contactOf(key: string): ChatKeys | undefined {
  const known = contacts.get(key);
  if (known) return known;
  try {
    const session = JSON.parse(readKey(key) ?? "null") as ChatSession | null;
    // As `listSessions` counts a chat.
    if (!session?.id || !session.mySeedB64 || !session.peerPubKeyB64 || !session.encKeyB64) return undefined;
    const contact = { key, id: session.id, peer: session.peerPubKeyB64, seed: session.mySeedB64 };
    contacts.set(key, contact);
    return contact;
  } catch {
    return undefined;
  }
}

/** The contact's key in the chat `sessionId`, without reading its messages again: what finds its link in the engine's state. */
export function sessionPeerKey(sessionId: string): string | undefined {
  const key = readableKey(sessionId);
  return key ? contactOf(key)?.peer : undefined;
}

/**
 * Of the chats that match, the one the list shows first: with two, the list's order is read through the page's one
 * cache (`listShownSessions`), so a chat's stored copy is parsed only when it changed, not per call.
 */
function firstOf(matches: ChatKeys[]): ChatKeys | undefined {
  if (matches.length < 2) return matches[0];
  const ids = new Set(matches.map((m) => m.id));
  const id = listShownSessions().find((s) => ids.has(s.id))?.id;
  return matches.find((m) => m.id === id);
}

/** The chat with this contact, as `listSessions()` would find it first. An attention event, a call offer, finds its chat this way. */
export function sessionIdForPeer(peerPubKeyB64: string): string | undefined {
  return firstOf(chatKeys().filter((c) => c.peer === peerPubKeyB64))?.id;
}

/**
 * `sessionIdForPeer` for many contacts: every chat's keys read once, when this is called, not once per contact asked
 * for. For one pass (an engine state): a chat stored after it is not in it.
 */
export function sessionIdsByPeer(): (peerPubKeyB64: string) => string | undefined {
  const byPeer = new Map<string, ChatKeys[]>();
  for (const c of chatKeys()) {
    const matches = byPeer.get(c.peer);
    if (matches) matches.push(c);
    else byPeer.set(c.peer, [c]);
  }
  return (peerPubKeyB64) => firstOf(byPeer.get(peerPubKeyB64) ?? [])?.id;
}

/**
 * Each chat's id, my seed in it and its contact's key, in no order, read as `sessionIdForPeer` reads them: what an
 * invite's ownership check needs, with no chat's messages.
 */
export function knownChatKeys(): { id: string; seedB64: string; peerPubKeyZ32: string }[] {
  return chatKeys().map((c) => ({ id: c.id, seedB64: c.seed, peerPubKeyZ32: c.peer }));
}

/** Per chat's key: its names, with the stored text they were read from. */
const names = new Map<string, { raw: string; label?: string; nick?: string }>();

/**
 * The names of the chat with this contact (the chat's label, the contact's nickname), from the chat `sessionIdForPeer`
 * finds; that chat's stored copy is parsed again only when it changed. Undefined with no chat.
 */
export function chatNamesForPeer(peerPubKeyB64: string): { label?: string; nick?: string } | undefined {
  const chat = firstOf(chatKeys().filter((c) => c.peer === peerPubKeyB64));
  const found = chat && namesOf(chat);
  forgetGoneNames();
  return found;
}

/** A chat's names, its stored copy parsed again only when it changed. Undefined when it is not stored or unreadable. */
function namesOf(chat: ChatKeys): { label?: string; nick?: string } | undefined {
  if (engineBacked.has(chat.key)) {
    const session = loadEngineSession(chat.key);
    return session ? { label: session.label, nick: session.nick } : undefined;
  }
  const raw = readKey(chat.key);
  if (!raw) return undefined;
  let known = names.get(chat.key);
  if (known?.raw !== raw) {
    try {
      const session = parseSession(raw);
      names.set(chat.key, known = { raw, label: session.label, nick: session.nick });
    } catch {
      return undefined;
    }
  }
  return { label: known.label, nick: known.nick };
}

function forgetGoneNames(): void {
  for (const key of names.keys()) if (!contacts.has(key)) names.delete(key);
}

/**
 * Per contact's key: the chat `sessionIdForPeer` finds, with the names `chatNamesForPeer` gives, from one look through
 * the stored chats. Each look walks every key of the page's storage, so a list of every contact (the push worker's
 * table, built again at each message that comes) asking one contact at a time walked it once or twice per chat.
 */
export function chatsByPeer(): Map<string, { id: string; label?: string; nick?: string }> {
  const byPeer = new Map<string, ChatKeys[]>();
  for (const chat of chatKeys()) {
    const same = byPeer.get(chat.peer);
    if (same) same.push(chat);
    else byPeer.set(chat.peer, [chat]);
  }
  const found = new Map<string, { id: string; label?: string; nick?: string }>();
  for (const [peer, matches] of byPeer) {
    const chat = firstOf(matches);
    if (chat) found.set(peer, { id: chat.id, ...namesOf(chat) });
  }
  forgetGoneNames();
  return found;
}

/** Per storage prefix, per chat's key: the stored text and what it counts, `after[i]` the unread from message `i` on. */
const unreadCounts = new Map<string, Map<string, { raw: string; id?: string; older: number; after: number[] }>>();

/**
 * Unread messages in the chats kept under a storage prefix: another profile's, read without starting it
 * (the account bar's switcher). Same count as the chat list's: messages since the last read one. A chat's stored copy
 * is parsed again only when it changed.
 */
export function unreadUnder(prefix: string): number {
  let unread = 0;
  const known = unreadCounts.get(prefix);
  const counts = new Map<string, { raw: string; id?: string; older: number; after: number[] }>();
  const current = prefix === getPrefix();
  for (let i = 0; i < localStorage.length; i++) {
    try {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix) || key.slice(prefix.length).includes("_")) continue;
      if (current && engineBacked.has(key)) {
        const session = loadEngineSession(key);
        if (session) unread += getUnreadCount(session);
        continue;
      }
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      let chat = known?.get(key);
      if (chat?.raw !== raw) chat = countsOf(raw);
      counts.set(key, chat);
      if (!chat.id) continue;
      const cachedUnread = localStorage.getItem(`${prefix}unread_${chat.id}`);
      if (cachedUnread !== null) {
        unread += parseInt(cachedUnread, 10) || 0;
      } else if (chat.after.length > 1) {
        const read = parseInt(localStorage.getItem(`${prefix}read_${chat.id}`) ?? "0", 10) || 0;
        unread += chat.after[Math.min(Math.max(0, read - chat.older), chat.after.length - 1)]!;
      }
    } catch {
      continue;
    }
  }
  unreadCounts.set(prefix, counts);
  return unread;
}

/** A stored chat's unread counts from each message on; no `id` when the text is not a chat. */
function countsOf(raw: string): { raw: string; id?: string; older: number; after: number[] } {
  try {
    const session = JSON.parse(raw) as ChatSession | null;
    if (!session?.id || !session.mySeedB64 || !session.peerPubKeyB64 || !session.encKeyB64 || !Array.isArray(session.messages)) return { raw, older: 0, after: [0] };
    const after = new Array<number>(session.messages.length + 1).fill(0);
    for (let i = session.messages.length - 1; i >= 0; i--) after[i] = after[i + 1]! + unreadWeight(session.messages[i]!);
    return { raw, id: session.id, older: session.older ?? 0, after };
  } catch {
    return { raw, older: 0, after: [0] };
  }
}

export function getLastReadCount(sessionId: string): number {
  try {
    const val = readKey(`${getPrefix()}read_${sessionId}`);
    return val ? parseInt(val, 10) : 0;
  } catch {
    return 0;
  }
}

export function getLastReadId(sessionId: string): string | null {
  try {
    return readKey(`${getPrefix()}read_id_${sessionId}`);
  } catch {
    return null;
  }
}

/** The time of the message last read (`read_at_<id>`, beside `read_id_<id>`): none on a mark made before it was kept. */
function getLastReadAt(sessionId: string): number | undefined {
  try {
    const value = Number(readKey(`${getPrefix()}read_at_${sessionId}`) ?? NaN);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function setReadCount(sessionId: string, count: number, lastId?: string, lastAt?: number): void {
  try {
    const key = `${getPrefix()}read_${sessionId}`;
    const value = String(count);
    if (unsaved.has(key) || (localStorage.getItem(key) ?? "0") !== value) {
      writeKey(key, value);
    }
    if (lastId) {
      const idKey = `${getPrefix()}read_id_${sessionId}`;
      if (unsaved.has(idKey) || localStorage.getItem(idKey) !== lastId) {
        writeKey(idKey, lastId);
      }
    }
    if (lastAt !== undefined) {
      const atKey = `${getPrefix()}read_at_${sessionId}`;
      if (unsaved.has(atKey) || localStorage.getItem(atKey) !== String(lastAt)) {
        writeKey(atKey, String(lastAt));
      }
    }
    const unreadKey = `${getPrefix()}unread_${sessionId}`;
    if (unsaved.has(unreadKey) || localStorage.getItem(unreadKey) !== null) {
      forgetKey(unreadKey);
    }
  } catch {
    // storage unavailable
  }
}

let sessionReadListener: ((sessionId: string, upToTimestamp: number, messageId?: string) => void) | null = null;

export function setSessionReadListener(
  listener: ((sessionId: string, upToTimestamp: number, messageId?: string) => void) | null,
): void {
  sessionReadListener = listener;
}

export function markSessionAsRead(sessionId: string): void {
  const session = readShown(sessionId)?.parsed;
  if (!session) return;
  const prevRead = getLastReadCount(sessionId);
  const total = (session.older ?? 0) + session.messages.length;
  // While session sync is active and this chat has not hydrated from the engine yet, never lower its stored read mark.
  if (syncActive && !engineBacked.has(getKey(sessionId)) && total < prevRead) {
    return;
  }
  const newest = session.messages[session.messages.length - 1];
  setReadCount(sessionId, total, newest?.id, newest?.timestamp);
  if (total > prevRead && newest && sessionReadListener) {
    sessionReadListener(sessionId, newest.timestamp, newest.id);
  }
}

/**
 * Advances `sessionId`'s read mark for an inbound `companion-sync/1` `chat.read` cursor, never lowering an already
 * higher local read mark. When `messageId` is held locally, advances to that row only; `upToTimestamp` is used only as
 * fallback when `messageId` is absent or unknown locally.
 */
export function advanceSessionReadTo(sessionId: string, upToTimestamp: number, messageId?: string): boolean {
  const session = readShown(sessionId)?.parsed;
  if (!session || (upToTimestamp <= 0 && !messageId)) return false;
  let idx = messageId ? session.messages.findIndex((m) => m.id === messageId) : -1;
  if (idx < 0 && upToTimestamp > 0) {
    for (let i = 0; i < session.messages.length; i++) {
      if (session.messages[i]!.timestamp <= upToTimestamp) idx = i;
    }
  }
  if (idx < 0) return false;
  const nextRead = (session.older ?? 0) + idx + 1;
  if (nextRead <= getLastReadCount(sessionId)) return false;
  setReadCount(sessionId, nextRead, session.messages[idx]?.id, session.messages[idx]?.timestamp);
  return true;
}

/**
 * Puts a whole chat's read mark back on what was read. The mark counts rows (`read_<id>`), and a row deleted for
 * everyone takes its place in that count with it only on a page that held it (`deleteMessages`): the extension's peer
 * hears a delete with no tab open, and the next tab got the chat without the row, its old place still counted, so a
 * message that came after read as read. Counted again here up to the message read (`read_id_<id>`), or, that one
 * deleted too, up to its time (`read_at_<id>`; a mark made before that time was kept stays as it is). Never raised: a
 * late row placed before the one read stays unread. Returns whether the mark moved.
 */
export function anchorReadMark(session: ChatSession): boolean {
  if (session.older) return false;
  const readId = getLastReadId(session.id);
  const read = getLastReadCount(session.id);
  if (!readId || read <= 0) return false;
  const { messages } = session;
  let count = -1;
  // Mostly the newest row: looked for from the end.
  for (let i = messages.length - 1; i >= 0 && count < 0; i--) if (messages[i]!.id === readId) count = i + 1;
  const at = count > 0 ? messages[count - 1]!.timestamp : getLastReadAt(session.id);
  if (count < 0) {
    if (at === undefined) return false;
    count = 0;
    while (count < messages.length && messages[count]!.timestamp <= at) count++;
  }
  if (count >= read) return false;
  setReadCount(session.id, count, messages[count - 1]?.id, at);
  return true;
}

/**
 * Snapshots non-zero unread counts of engine-backed chats when this page leaves (`pagehide`), so another profile's
 * switcher (`unreadUnder`) can count them without writing to `localStorage` during active chat traffic.
 */
export function flushEngineUnreadCounts(): void {
  const prefix = getPrefix();
  for (const key of [...engineSessions.keys()]) {
    if (!key.startsWith(prefix)) continue;
    // A chat whose record is gone (Clear all data, or deleted in another page) leaves no count behind.
    const session = loadEngineSession(key);
    if (!session) continue;
    const unread = getUnreadCount(session);
    const unreadKey = `${prefix}unread_${session.id}`;
    try {
      if (unread > 0) localStorage.setItem(unreadKey, String(unread));
      else localStorage.removeItem(unreadKey);
    } catch {
      // storage full or unavailable
    }
  }
}

/**
 * What counts as unread: what came to me since the last read message. Never a message of mine (one forwarded here
 * from another chat lands while this one is not open) nor a join line, which the other side's app adds by itself.
 * Of a call's lines, only a missed call: the others tell of a call I was on or made, written while its chat was
 * loaded off screen (it rang, or I opened another chat during it).
 */
function countsAsUnread(message: ChatMessage): boolean {
  if (message.callEvent) return message.callEvent.type === "call_missed";
  return (
    message.sender !== "me" &&
    message.systemEvent?.type !== "join" &&
    !isHiddenPlsEscrowProtocolMessage(message)
  );
}

/** The most calls one line says it stands for: a stored count past it (a damaged or hand-edited copy) reads as this. */
export const MAX_CALL_LINE_COUNT = 9_999;

/**
 * How many calls a call's line stands for (`callEvent.count`): one for a line without a count, as every line written
 * before it was, and for a count that is not a whole number of at least two. Never more than `MAX_CALL_LINE_COUNT`.
 */
export function callLineCount(event: { count?: unknown } | undefined): number {
  const count = event?.count;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 2) return 1;
  return Math.min(count, MAX_CALL_LINE_COUNT);
}

/**
 * How long after a chat's last missed call another missed call is counted on that line ("12 missed calls") instead of
 * adding lines of its own: a contact who rings and hangs up over and over leaves one line (agents#992).
 */
export const MISSED_BURST_MS = 5 * 60_000;

/** A missed call's line as the history keeps it, in English (worded in the person's language where it is drawn). */
export function missedCallText(hasVideo: boolean | undefined, count: number): string {
  const kind = hasVideo ? "video" : "audio";
  return count > 1 ? `${count} missed ${kind} calls` : `Missed ${kind} call`;
}

/**
 * Adds a missed call's line, or counts it on the chat's last line when that is a missed call of the same kind less
 * than `MISSED_BURST_MS` old: then the call's own "Incoming call" line (`rang`, when it rang) goes too, so a burst of
 * calls is one line. The line counted on must still be unread, unless the chat is on screen (`seen`): one the person
 * read stays as it was read, and the next call starts a line of its own. `line`: the id of the line that says it.
 * The call's own ids are remembered as deleted, so the same offer heard again (the app reopened) is not counted twice.
 * `recordOnly`: this page holds the chat's stored record alone, without the rows the engine keeps (the extension's
 * peer, with no tab open): its last line is the chat's last only when the engine's newest row (`newestAt`) is no newer,
 * and it is unread when it came after the message last read (`read_at_<id>`), as the read count counts rows it lacks.
 */
export function addMissedCall(
  sessionId: string,
  message: ChatMessage,
  { rang, seen = false, recordOnly }: { rang?: string; seen?: boolean; recordOnly?: { newestAt: number } } = {},
): { session: ChatSession; line: string } | null {
  const session = loadSession(sessionId);
  if (!session) return null;
  const known = new Set(session.deletedIds);
  for (const m of session.messages) known.add(m.id);
  if (known.has(message.id)) return { session, line: message.id };
  const messages = session.messages;
  let end = messages.length;
  const rangAt = rang !== undefined && messages[end - 1]?.id === rang ? end - 1 : -1;
  if (rangAt >= 0) end--;
  const last = messages[end - 1];
  const countsOn = (line: ChatMessage) => {
    if (!recordOnly) return seen || end - 1 >= getLastReadCount(sessionId) - (session.older ?? 0);
    const readAt = getLastReadAt(sessionId);
    return line.timestamp >= recordOnly.newestAt && (readAt !== undefined ? readAt < line.timestamp : getLastReadCount(sessionId) === 0);
  };
  const burst = last?.sender === "system" && last.callEvent?.type === "call_missed"
    && !!last.callEvent.hasVideo === !!message.callEvent?.hasVideo
    && message.timestamp >= last.timestamp && message.timestamp - last.timestamp < MISSED_BURST_MS
    && countsOn(last);
  if (!burst) {
    const added = addMessage(sessionId, message);
    return added && { session: added, line: message.id };
  }
  const count = Math.min(callLineCount(last.callEvent) + 1, MAX_CALL_LINE_COUNT);
  messages[end - 1] = { ...last, timestamp: message.timestamp, text: missedCallText(last.callEvent!.hasVideo, count), callEvent: { ...last.callEvent!, count } };
  // The first call's own Incoming line goes too, once its line counts more than it: the burst is one line.
  const twin = last.id.startsWith("system_call_call_missed_") ? last.id.replace("system_call_call_missed_", "system_call_call_received_") : undefined;
  const twinAt = twin !== undefined && messages[end - 2]?.id === twin ? end - 2 : -1;
  const gone = [message.id];
  let lastRead = getLastReadCount(sessionId);
  for (const [at, id] of [[rangAt, rang], [twinAt, twin]] as const) {
    if (at < 0 || id === undefined) continue;
    messages.splice(at, 1);
    gone.push(id);
    // Unread is "messages since the last read one": a read line that goes takes its place in that count with it. Not
    // counted in a record without the engine's rows: the line counted on is unread, and so are its call's lines.
    if (!recordOnly && (session.older ?? 0) + at < lastRead) lastRead--;
  }
  session.deletedIds = [...(session.deletedIds ?? []), ...gone].slice(-MAX_DELETED_IDS);
  session.lastSyncAt = Date.now();
  saveSession(session);
  if (lastRead !== getLastReadCount(sessionId)) setReadCount(sessionId, lastRead);
  return { session, line: last.id };
}

/** Takes one call back off a line that counts several (a held call that rang after all): one less, at least one. */
export function uncountMissedCall(sessionId: string, line: string): ChatSession | null {
  const session = loadSession(sessionId);
  const index = session?.messages.findIndex((m) => m.id === line) ?? -1;
  const message = session?.messages[index];
  if (!session || !message?.callEvent || callLineCount(message.callEvent) < 2) return null;
  const count = callLineCount(message.callEvent) - 1;
  const { count: _drop, ...event } = message.callEvent;
  session.messages[index] = { ...message, text: missedCallText(event.hasVideo, count), callEvent: count > 1 ? { ...event, count } : event };
  saveSession(session);
  return session;
}

/** What a message adds to the unread count: a line of several missed calls, each of them (`callLineCount`). */
function unreadAfter(messages: readonly ChatMessage[], read: number): number {
  let unread = 0;
  for (let i = Math.max(0, read); i < messages.length; i++) {
    unread += unreadWeight(messages[i]!);
  }
  return unread;
}
/** What a message adds to a chat's unread count: a call line as many calls as it holds. */
const unreadWeight = (message: ChatMessage) => (countsAsUnread(message) ? (message.callEvent ? callLineCount(message.callEvent) : 1) : 0);

export function getUnreadCount(session: ChatSession): number {
  // A session read without its older messages counts from its first one kept.
  return unreadAfter(session.messages, getLastReadCount(session.id) - (session.older ?? 0));
}

/**
 * Keeps the chat's contact name to what the contact itself last said (on the paired session, or in a legacy
 * chat's record); `""` means they have none to show. Returns whether anything changed.
 */
export function setSessionPeerNick(sessionId: string, peerNick: string): boolean {
  const session = loadSession(sessionId);
  if (!session) return false;
  const nick = peerDisplayName(peerNick);
  if (session.nickSource === "profile" && session.nick === nick) return false;
  session.nick = nick;
  session.nickSource = "profile";
  saveSession(session);
  return true;
}

export function updateSessionLabel(sessionId: string, label: string): void {
  const session = loadSession(sessionId);
  if (!session) return;
  session.label = chatLabelOf(label);
  saveSession(session);
}

/**
 * Whether this side already announced itself on a chat. Written outside the
 * `ghostly` namespace once, which meant deleting a chat and "Clear all data"
 * both left one key per chat behind, each carrying its session id.
 */
export const LEGACY_JOIN_PREFIX = "joinSent_";

function joinKey(sessionId: string): string {
  return `${getPrefix()}join_${sessionId}`;
}

export function hasAnnouncedJoin(sessionId: string): boolean {
  try {
    return (
      localStorage.getItem(joinKey(sessionId)) === "true" ||
      localStorage.getItem(LEGACY_JOIN_PREFIX + sessionId) === "true"
    );
  } catch {
    return false;
  }
}

export function markJoinAnnounced(sessionId: string): void {
  try {
    localStorage.setItem(joinKey(sessionId), "true");
    localStorage.removeItem(LEGACY_JOIN_PREFIX + sessionId);
  } catch {
    // storage full or unavailable
  }
}

/** False when the code could not be stored (storage full or unavailable). */
export function saveInviteCode(sessionId: string, code: string): boolean {
  try {
    localStorage.setItem(`${getPrefix()}invite_${sessionId}`, code);
    return true;
  } catch {
    // storage full or unavailable
    return false;
  }
}

export function forgetInviteCode(sessionId: string): void {
  localStorage.removeItem(`${getPrefix()}invite_${sessionId}`);
}

export function getInviteCode(sessionId: string): string | null {
  try {
    return localStorage.getItem(`${getPrefix()}invite_${sessionId}`);
  } catch {
    return null;
  }
}

/**
 * The id sessions were stored under before ids became random: a 32-bit hash of
 * the first characters of the keys. Only used to find those sessions again.
 */
function legacySessionId(mySeedB64: string, peerPubKeyB64: string): string {
  const combined = mySeedB64.slice(0, 8) + peerPubKeyB64.slice(0, 8);
  let hash = 0;
  for (let i = 0; i < combined.length; i++) {
    const char = combined.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

/** 128 random bits. Opaque: the id is what goes in the URL, never the keys. */
function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The stored session for this pair of keys, whatever id it was stored under. */
export function findSession(
  mySeedB64: string,
  peerPubKeyB64: string,
): ChatSession | null {
  const matches = (s: ChatSession | null): s is ChatSession =>
    !!s && s.mySeedB64 === mySeedB64 && s.peerPubKeyB64 === peerPubKeyB64;
  const legacy = loadSession(legacySessionId(mySeedB64, peerPubKeyB64));
  if (matches(legacy)) return legacy;
  return listSessions().find(matches) ?? null;
}

export interface SessionKeys {
  profile?: "paired-chat/1";
  deliveryMode?: "stream" | "dht";
  seedB64: string;
  peerPubKeyB64: string;
  encKeyB64: string;
  participationSeedB64?: string;
  peerParticipationKeyB64?: string;
}

/** What the engine needs to run a stored session's link (`ensureLink`). */
export function sessionLinkParams(session: ChatSession): LinkParams {
  return {
    profile: session.profile,
    deliveryMode: session.deliveryMode,
    seedB64: session.mySeedB64,
    peerPubKeyZ32: session.peerPubKeyB64,
    encKeyB64: session.encKeyB64,
    ...(session.participationSeedB64 ? { participationSeedB64: session.participationSeedB64 } : {}),
    ...(session.peerParticipationKeyB64 ? { peerParticipationKeyZ32: session.peerParticipationKeyB64 } : {}),
  };
}

/** What `ensureSession` throws when a new chat could not be stored: the storage is full (errorText.ts says it). */
export const NO_ROOM_FOR_CHAT = "There is no room left on this device for a new chat";

/** What `ensureSession` throws for keys whose own seed is another contact's chat here (errorText.ts says it as an invalid invite). */
export const SEED_OF_ANOTHER_CHAT = "This invite's keys belong to another chat on this device";

/**
 * The id of the session for these keys, stored first if it is new. Chats are
 * routed by this id so the keys never reach the address bar or the history.
 * A new one that could not be stored (or its invite, which the chat shows) throws
 * `NO_ROOM_FOR_CHAT`: its id would open no chat. One whose own seed is a stored chat's
 * with another contact throws `SEED_OF_ANOTHER_CHAT`: the engine keys a chat by its own
 * seed, so it would run on that chat's link, and what is typed in it would go to that contact.
 */
export function ensureSession(
  keys: SessionKeys,
  options: { inviteCode?: string; createdAt?: number; viaLink?: boolean } = {},
): string {
  const existing = findSession(keys.seedB64, keys.peerPubKeyB64);
  if (existing && existing.profile !== keys.profile) throw new Error("Invitation profile does not match this stored conversation");
  if (!existing && chatKeys().some((chat) => chat.seed === keys.seedB64)) throw new Error(SEED_OF_ANOTHER_CHAT);
  const id = existing?.id ?? newSessionId();
  if (!existing) {
    const saved = saveSession({
      id,
      profile: keys.profile,
      deliveryMode: keys.deliveryMode,
      mySeedB64: keys.seedB64,
      peerPubKeyB64: keys.peerPubKeyB64,
      encKeyB64: keys.encKeyB64,
      ...(keys.participationSeedB64 ? { participationSeedB64: keys.participationSeedB64 } : {}),
      ...(keys.peerParticipationKeyB64 ? { peerParticipationKeyB64: keys.peerParticipationKeyB64 } : {}),
      messages: [],
      createdAt: options.createdAt ?? Date.now(),
      ...(options.viaLink ? { viaLink: true as const } : {}),
    });
    // Held only in this page, it would be gone at a reload, its link with it: not made at all.
    if (!saved) { forgetKey(getKey(id)); throw new Error(NO_ROOM_FOR_CHAT); }
  }
  if (options.inviteCode && !saveInviteCode(id, options.inviteCode) && !existing) {
    forgetKey(getKey(id));
    throw new Error(NO_ROOM_FOR_CHAT);
  }
  return id;
}

/**
 * How many chats made by an invite link may wait for an answer at once. Opening a link takes nothing from the person
 * (a page can send the browser to one), and each chat it makes is a row to delete and a link the engine runs: past
 * this, a link makes no chat until one of them is answered or deleted. Join's paste and scan are the person's own act
 * and are not counted.
 */
export const LINK_CHATS_WAITING = 3;

/** The chats an invite link made that nothing came back from yet: no message, no name, no sync. */
export function linkChatsWaiting(): number {
  return listSessions().filter((s) => s.viaLink && !s.messages.length && !s.older && !s.lastSyncAt && !s.nick).length;
}
