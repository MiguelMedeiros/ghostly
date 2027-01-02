import { toBase64Url } from "@ghostly/core";
import { whenDataKeyDropped } from "../engine/dataKey";
import { idbStoragePort } from "../engine/db";
import { openRows } from "../engine/sealedRows";
import {
  normalizeSearchQuery,
  type ChatMessageSummary,
  type FindByPaymentOptions,
  type MessageCursor,
  type MessagePageAfterQuery,
  type MessagePageQuery,
  type MessageSearchCursor,
  type MessageSearchPage,
  type MessageSummaryOptions,
  type SearchMessagesOptions,
  type StoragePort,
} from "../engine/storagePort";
import { fileSpace } from "../shared/fileBytes";
import { STORES, committed, openDb, wrap } from "../shared/idb";
import { withoutFrame } from "../shared/messageChanges";
import { carriesEscrowBlock, isHiddenPlsEscrowProtocolMessage } from "../shared/plsEscrowFilter";
import type { MessagePage, StoredMessage } from "../shared/types";

export type DesktopSqliteInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export type DesktopMessageStoragePort = Pick<
  StoragePort,
  | "getMessages"
  | "keepNewest"
  | "takeNewest"
  | "hasMessage"
  | "getMessage"
  | "getMessagesById"
  | "getMessagePage"
  | "getMessagePageAfter"
  | "getCardMessages"
  | "getFileMessages"
  | "getFramedMessages"
  | "getEscrowBlockMessages"
  | "findByFileId"
  | "findByPaymentId"
  | "findByWireId"
  | "findByReplyTo"
  | "searchMessages"
  | "getMessageSummary"
  | "addMessage"
  | "putMessage"
  | "updateDelivery"
  | "patchMessage"
  | "patchMessages"
  | "deleteMessage"
>;

export interface DesktopChatSummary {
  linkId: string;
  messageCount: number;
  fileCount: number;
  framedCount: number;
  waitingSendCount: number;
  cardDueCount: number;
  undeliveredCount: number;
  lastMessageAt: number;
  lastSaidAt: number;
  lastPeerAt: number;
  lastMentionAt: number;
}

interface OpenStoreResponse {
  migratedFromLegacy: boolean;
  sealed: boolean;
  locked: boolean;
  messageCount: number;
}

interface WriteStoreResponse {
  added: boolean;
  count: number;
}

export interface DesktopSqliteStorageOptions {
  invoke: DesktopSqliteInvoke;
  /** Profile storage space (`ghostly` or `ghostly_<ns>`). Defaults to `fileSpace()` (`databaseName()`). */
  space?: string | (() => string);
  /** Delegate for non-message stores (`links`, `groups`, `services`, `settings`) and fallback outside Tauri Desktop. */
  delegate?: StoragePort;
  /** Whether Tauri Desktop SQLite IPC is available in this runtime. Defaults to `true` unless explicitly false. */
  available?: boolean | (() => boolean);
  /** Open the profile's SQLite store in AES-256-GCM + HMAC-SHA256 sealed mode (`messages_fts` stays empty). */
  sealed?: boolean;
  /** 32-byte profile master key when opening or resealing a sealed store. */
  key?: Uint8Array;
  /** Atomically migrate an existing unsealed SQLite store to sealed mode before opening. */
  reseal?: boolean;
  /** Rows migrated per IndexedDB read / SQLite write batch on first boot (default 500, max 2000). */
  migrationBatchSize?: number;
}

const DEFAULT_MIGRATION_BATCH = 500;
/** `getMessageSummary`'s default `scanLimit`, as in the Rust store and `idbStoragePort`. */
const DEFAULT_SUMMARY_SCAN = 256;
const MAX_BATCH_ROWS = 2_000;
const MAX_SEARCH_PAGE_LIMIT = 10_000;
const UNAVAILABLE_ERROR = /Not running in Tauri|Not available on this platform|__TAURI_INTERNALS__/i;

let externalMessagesReader: ((space: string) => Promise<StoredMessage[] | null>) | null = null;
const liveStores = new Set<DesktopSqliteMessageStore>();

/** Registers how backups and handoffs read messages stored outside WebView IndexedDB for `space` (Desktop SQLite). */
export function registerExternalMessagesReader(
  reader: ((space: string) => Promise<StoredMessage[] | null>) | null,
): void {
  externalMessagesReader = reader;
}

/** Reads messages stored outside IndexedDB for `space`, or `null` when the platform keeps messages in IndexedDB. */
export async function readExternalMessages(space: string): Promise<StoredMessage[] | null> {
  return externalMessagesReader ? externalMessagesReader(space) : null;
}

/** Reads every stored message of `space` from Desktop SQLite when `messages/<space>/messages.sqlite` exists. */
export async function readDesktopSqliteMessagesIfPresent(
  invoke: DesktopSqliteInvoke,
  space: string,
): Promise<StoredMessage[] | null> {
  const summaries = (await invoke("message_store_query", {
    space,
    onlyIfExists: true,
    query: { op: "getAllChatSummaries" },
  })) as DesktopChatSummary[] | null;
  if (summaries === null) return null;
  const all: StoredMessage[] = [];
  for (const summary of summaries) {
    const rows = (await invoke("message_store_query", {
      space,
      query: { op: "getMessages", linkId: summary.linkId },
    })) as StoredMessage[];
    for (const row of rows) all.push(row);
  }
  return all;
}

/** Resets any live JS wrapper for `space` and removes `messages/<space>/` on disk through Rust. */
export async function dropDesktopSqliteSpace(invoke: DesktopSqliteInvoke, space: string): Promise<void> {
  for (const instance of liveStores) instance.notifySpaceDropped(space);
  await invoke("message_store_drop", { space });
}

function isUnavailableError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return UNAVAILABLE_ERROR.test(text);
}

/** Native Tauri SQLite + trigram FTS5 message store implementing `DesktopMessageStoragePort`. */
export class DesktopSqliteMessageStore implements DesktopMessageStoragePort {
  private readonly invoke: DesktopSqliteInvoke;
  private readonly resolveSpace: () => string;
  private readonly fallbackPort: StoragePort;
  private readonly checkAvailable: () => boolean;
  private readonly batchSize: number;
  private sealedOpt?: boolean;
  private pendingKey: Uint8Array | null;
  private pendingReseal: boolean;
  private stopDropListener: (() => void) | null = null;

  private openedSpace: string | null = null;
  private readyPromise: Promise<"sqlite" | "fallback"> | null = null;
  private fallback = false;
  private queue: Promise<unknown> = Promise.resolve();
  private keepLimit = 0;
  private readonly keptNewest = new Map<string, MessagePage>();
  private readonly writeTurns = new Map<string, number>();
  private readonly writesOn = new Map<string, number>();

  constructor(options: DesktopSqliteStorageOptions) {
    this.invoke = options.invoke;
    const spaceOpt = options.space;
    this.resolveSpace = typeof spaceOpt === "function" ? spaceOpt : spaceOpt !== undefined ? () => spaceOpt : fileSpace;
    this.fallbackPort = options.delegate ?? idbStoragePort;
    const avail = options.available;
    this.checkAvailable = typeof avail === "function" ? avail : avail !== undefined ? () => avail : () => true;
    this.batchSize = Math.max(1, Math.min(MAX_BATCH_ROWS, Math.trunc(options.migrationBatchSize ?? DEFAULT_MIGRATION_BATCH)));
    this.sealedOpt = options.sealed;
    this.pendingKey = options.key ? new Uint8Array(options.key) : null;
    this.pendingReseal = options.reseal === true;
    liveStores.add(this);
    if (this.sealedOpt) {
      this.stopDropListener = whenDataKeyDropped(() => {
        void this.lock().catch(() => {});
      });
    }
  }

  get usingFallback(): boolean {
    return this.fallback;
  }

  notifySpaceDropped(space: string): void {
    if (this.openedSpace === space || (!this.openedSpace && this.safeCurrentSpace() === space)) {
      this.readyPromise = null;
      this.openedSpace = null;
      this.keptNewest.clear();
    }
  }

  private safeCurrentSpace(): string | null {
    try {
      return this.resolveSpace();
    } catch {
      return null;
    }
  }

  private space(): string {
    return this.resolveSpace();
  }

  /** Opens the profile's SQLite store and runs the idempotent IndexedDB `STORES.messages` migration when needed. */
  async ensureReady(): Promise<"sqlite" | "fallback"> {
    if (!this.checkAvailable()) {
      this.fallback = true;
      return "fallback";
    }
    const currentSpace = this.space();
    if (this.openedSpace !== null && this.openedSpace !== currentSpace) {
      this.readyPromise = null;
      this.keptNewest.clear();
    }
    this.readyPromise ??= this.openAndMigrate(currentSpace).catch((error: unknown) => {
      this.readyPromise = null;
      this.openedSpace = null;
      throw error;
    });
    return this.readyPromise;
  }

  private async openAndMigrate(space: string): Promise<"sqlite" | "fallback"> {
    const keyBytes = this.pendingKey;
    const reseal = this.pendingReseal;
    let opened: OpenStoreResponse;
    try {
      opened = (await this.invoke("message_store_open", {
        space,
        ...(this.sealedOpt !== undefined ? { sealed: this.sealedOpt } : {}),
        ...(keyBytes ? { keyB64: toBase64Url(keyBytes) } : {}),
        ...(reseal ? { reseal: true } : {}),
      })) as OpenStoreResponse;
    } catch (error) {
      if (isUnavailableError(error)) {
        this.fallback = true;
        return "fallback";
      }
      throw error;
    }
    if (keyBytes) {
      keyBytes.fill(0);
      this.pendingKey = null;
    }
    this.pendingReseal = false;
    this.fallback = false;
    this.openedSpace = space;

    if (opened.sealed && !this.stopDropListener) {
      this.stopDropListener = whenDataKeyDropped(() => {
        void this.lock().catch(() => {});
      });
    }

    if (!opened.locked && typeof indexedDB !== "undefined") {
      await this.migrateIdbMessagesIfNeeded(space, opened.migratedFromLegacy);
    }
    return "sqlite";
  }

  private async migrateIdbMessagesIfNeeded(space: string, alreadyMigrated: boolean): Promise<void> {
    const database = await openDb();
    if (!database.objectStoreNames.contains(STORES.messages)) {
      if (!alreadyMigrated) {
        await this.invoke("message_store_open", { space, markMigrated: true });
      }
      return;
    }

    const legacyCount = await wrap(database.transaction(STORES.messages, "readonly").objectStore(STORES.messages).count());
    if (legacyCount === 0) {
      if (!alreadyMigrated) {
        await this.invoke("message_store_open", { space, markMigrated: true });
      }
      return;
    }

    let range: IDBKeyRange | undefined;
    for (;;) {
      const rawBatch = await wrap<StoredMessage[]>(
        database.transaction(STORES.messages, "readonly").objectStore(STORES.messages).getAll(range, this.batchSize),
      );
      if (!rawBatch.length) break;
      const openedBatch = await openRows(STORES.messages, rawBatch);
      await this.invoke("message_store_write", { space, messages: openedBatch });
      const last = rawBatch[rawBatch.length - 1]!;
      if (rawBatch.length < this.batchSize) break;
      range = IDBKeyRange.lowerBound([last.linkId, last.id], true);
    }

    // Commit and checkpoint `migrated_from_legacy = 1` in SQLite before scrubbing WebView IndexedDB.
    await this.invoke("message_store_open", { space, markMigrated: true });
    await committed(database.transaction(STORES.messages, "readwrite").objectStore(STORES.messages).clear());
  }

  async unlock(masterKey: Uint8Array, options?: { reseal?: boolean }): Promise<void> {
    this.sealedOpt = true;
    const copy = new Uint8Array(masterKey);
    try {
      const space = this.space();
      await this.invoke("message_store_open", {
        space,
        sealed: true,
        keyB64: toBase64Url(copy),
        ...(options?.reseal ? { reseal: true } : {}),
      });
      this.openedSpace = space;
      this.fallback = false;
      this.readyPromise = Promise.resolve("sqlite");
      if (!this.stopDropListener) {
        this.stopDropListener = whenDataKeyDropped(() => {
          void this.lock().catch(() => {});
        });
      }
      if (typeof indexedDB !== "undefined") {
        await this.migrateIdbMessagesIfNeeded(space, false);
      }
    } finally {
      copy.fill(0);
    }
  }

  async lock(): Promise<void> {
    this.keptNewest.clear();
    if (this.pendingKey) {
      this.pendingKey.fill(0);
      this.pendingKey = null;
    }
    const space = this.openedSpace ?? this.safeCurrentSpace();
    if (!space || this.fallback) return;
    await this.invoke("message_store_open", { space, lock: true });
  }

  async close(): Promise<void> {
    liveStores.delete(this);
    this.stopDropListener?.();
    this.stopDropListener = null;
    this.keptNewest.clear();
    if (this.pendingKey) {
      this.pendingKey.fill(0);
      this.pendingKey = null;
    }
    const space = this.openedSpace;
    this.openedSpace = null;
    this.readyPromise = null;
    if (!space || this.fallback) return;
    await this.invoke("message_store_close", { space });
  }

  private serial<T>(linkId: string | null, work: () => Promise<T>): Promise<T> {
    const turn = (delta: number) => {
      if (!linkId) return;
      this.writeTurns.set(linkId, (this.writeTurns.get(linkId) ?? 0) + 1);
      const next = (this.writesOn.get(linkId) ?? 0) + delta;
      if (next > 0) this.writesOn.set(linkId, next);
      else this.writesOn.delete(linkId);
      this.keptNewest.delete(linkId);
    };
    turn(1);
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run.finally(() => turn(-1));
  }

  private async query<T>(op: Record<string, unknown>): Promise<T> {
    return (await this.invoke("message_store_query", {
      space: this.space(),
      query: op,
    })) as T;
  }

  keepNewest(limit: number): void {
    const clamped = Math.max(0, Math.trunc(limit));
    this.keepLimit = clamped;
    this.keptNewest.clear();
    this.fallbackPort.keepNewest(clamped);
  }

  takeNewest(): Map<string, MessagePage> {
    if (this.fallback) return this.fallbackPort.takeNewest();
    const kept = new Map(this.keptNewest);
    this.keepLimit = 0;
    this.keptNewest.clear();
    this.fallbackPort.keepNewest(0);
    return kept;
  }

  async getMessages(linkId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessages(linkId);
    const turn = this.writeTurns.get(linkId);
    const messages = await this.query<StoredMessage[]>({ op: "getMessages", linkId });
    if (this.keepLimit > 0) {
      if (
        this.writeTurns.get(linkId) === turn
        && !this.writesOn.has(linkId)
        && messages.every((m) => Number.isFinite(m.timestamp))
      ) {
        this.keptNewest.set(linkId, {
          messages: structuredClone(messages.slice(-this.keepLimit).map(withoutFrame)),
          more: messages.length > this.keepLimit,
        });
      } else {
        this.keptNewest.delete(linkId);
      }
    }
    return messages;
  }

  async hasMessage(linkId: string, id: string): Promise<boolean> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.hasMessage(linkId, id);
    return this.query<boolean>({ op: "hasMessage", linkId, id });
  }

  async getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessage(linkId, id);
    const row = await this.query<StoredMessage | null>({ op: "getMessage", linkId, id });
    return row ?? undefined;
  }

  async getMessagesById(linkId: string, ids: readonly string[]): Promise<(StoredMessage | undefined)[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessagesById(linkId, ids);
    if (!ids.length) return [];
    const out: (StoredMessage | undefined)[] = [];
    for (let at = 0; at < ids.length; at += MAX_BATCH_ROWS) {
      const slice = ids.slice(at, at + MAX_BATCH_ROWS);
      const chunk = await this.query<(StoredMessage | null)[]>({ op: "getMessagesById", linkId, ids: slice });
      for (const row of chunk) out.push(row ?? undefined);
    }
    return out;
  }

  async getMessagePage(linkId: string, options: MessagePageQuery): Promise<MessagePage> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessagePage(linkId, options);
    const { limit, before, after } = options;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    return this.query<MessagePage>({
      op: "getMessagePage",
      linkId,
      limit,
      ...(before !== undefined ? { before: normalizeCursor(before) } : {}),
      ...(after !== undefined ? { after: normalizeCursor(after) } : {}),
    });
  }

  async getMessagePageAfter(linkId: string, options: MessagePageAfterQuery): Promise<MessagePage> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessagePageAfter(linkId, options);
    return this.getMessagePage(linkId, options);
  }

  async getCardMessages(): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getCardMessages();
    return this.query<StoredMessage[]>({ op: "getCardMessages" });
  }

  async getFileMessages(linkId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getFileMessages(linkId);
    return this.query<StoredMessage[]>({ op: "getFileMessages", linkId });
  }

  async getFramedMessages(linkId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getFramedMessages(linkId);
    return this.query<StoredMessage[]>({ op: "getFramedMessages", linkId });
  }

  /** The rows `carriesEscrowBlock` accepts, from the Rust store's escrow index (`escrow_block_rows`). */
  async getEscrowBlockMessages(linkId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") {
      const fallback = this.fallbackPort;
      if (fallback.getEscrowBlockMessages) return fallback.getEscrowBlockMessages(linkId);
      return (await fallback.getMessages(linkId)).filter(carriesEscrowBlock);
    }
    return this.query<StoredMessage[]>({ op: "getEscrowBlockMessages", linkId });
  }

  async findByFileId(linkId: string, fileId: string): Promise<StoredMessage | undefined> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.findByFileId(linkId, fileId);
    if (typeof fileId !== "string" || !fileId) return undefined;
    const row = await this.query<StoredMessage | null>({ op: "findByFileId", linkId, fileId });
    return row ?? undefined;
  }

  async findByPaymentId(
    linkId: string,
    paymentId: string,
    options?: FindByPaymentOptions,
  ): Promise<StoredMessage | undefined> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.findByPaymentId(linkId, paymentId, options);
    if (typeof paymentId !== "string" || !paymentId) return undefined;
    const row = await this.query<StoredMessage | null>({
      op: "findByPaymentId",
      linkId,
      paymentId,
      ...(options?.sender ? { sender: options.sender } : {}),
    });
    return row ?? undefined;
  }

  async findByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.findByWireId(linkId, wireId);
    if (typeof wireId !== "string" || !wireId) return [];
    return this.query<StoredMessage[]>({ op: "findByWireId", linkId, wireId });
  }

  async findByReplyTo(linkId: string, targetMessageId: string): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.findByReplyTo(linkId, targetMessageId);
    if (typeof targetMessageId !== "string" || !targetMessageId) return [];
    return this.query<StoredMessage[]>({ op: "findByReplyTo", linkId, targetMessageId });
  }

  async searchMessages(query: string, options: SearchMessagesOptions): Promise<MessageSearchPage> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.searchMessages(query, options);
    const { limit, cursor, maxScan, linkId, linkIds } = options;
    if (
      typeof query !== "string"
      || !Number.isFinite(limit)
      || limit < 1
      || (maxScan !== undefined && (!Number.isFinite(maxScan) || maxScan < 1))
    ) {
      return { messages: [] };
    }
    const want = Math.trunc(limit);
    let remScan = maxScan !== undefined ? Math.trunc(maxScan) : undefined;
    let cur = cursor !== undefined ? normalizeSearchCursor(cursor) : undefined;
    const collected: StoredMessage[] = [];
    let nextCursor: MessageSearchCursor | undefined;
    while (collected.length < want) {
      const askLimit = Math.min(MAX_SEARCH_PAGE_LIMIT, want - collected.length);
      const page = await this.query<MessageSearchPage & { scanned?: number }>({
        op: "searchMessages",
        query,
        ...(linkId !== undefined ? { linkId } : {}),
        ...(linkIds !== undefined ? { linkIds: [...linkIds] } : {}),
        limit: askLimit,
        ...(cur !== undefined ? { cursor: cur } : {}),
        ...(remScan !== undefined ? { maxScan: remScan } : {}),
      });
      // The Rust store reads every row's words, an escrow protocol line the chat hides included: leave those out here,
      // and keep advancing while hidden matches consumed slots of `limit` within the remaining scan budget.
      for (const m of page.messages) {
        if (!isHiddenPlsEscrowProtocolMessage(m)) collected.push(m);
      }
      nextCursor = page.nextCursor;
      if (!page.nextCursor || collected.length >= want || page.messages.length < askLimit) break;
      if (remScan !== undefined) {
        // Rows the store inspected, the ones that didn't match included; a page without the count spent the budget.
        remScan -= page.scanned ?? remScan;
        if (remScan < 1) break;
      }
      const next = normalizeSearchCursor(page.nextCursor);
      if (cur && next.linkId === cur.linkId && next.timestamp === cur.timestamp && next.id === cur.id) break;
      cur = next;
    }
    return nextCursor ? { messages: collected, nextCursor } : { messages: collected };
  }

  async getMessageSummary(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.getMessageSummary(linkId, options);
    const summary = await this.query<ChatMessageSummary>({
      op: "getMessageSummary",
      linkId,
      ...(options?.needMention !== undefined ? { needMention: options.needMention } : {}),
      ...(options?.skipId !== undefined ? { skipId: options.skipId } : {}),
      ...(options?.scanLimit !== undefined ? { scanLimit: Math.max(1, Math.trunc(options.scanLimit)) } : {}),
    });
    // The Rust store takes an escrow protocol line the chat hides for a message. When it picked none, its marks are the
    // ones the other stores read; when it picked one, the marks are read again here past the hidden lines.
    const picked = [summary.lastMessage, summary.lastPeerMessage, summary.lastMentionMessage];
    if (!picked.some((m) => m && isHiddenPlsEscrowProtocolMessage(m))) return summary;
    return this.summaryOfShownRows(linkId, options);
  }

  /** `getMessageSummary` walked here over `getMessagePage`, skipping hidden escrow protocol lines as `idbStoragePort` does. */
  private async summaryOfShownRows(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary> {
    const needMention = options?.needMention ?? linkId.startsWith("group:");
    const skipId = options?.skipId;
    const scanLimit = Math.max(1, Math.trunc(options?.scanLimit ?? DEFAULT_SUMMARY_SCAN));
    const step = Math.min(scanLimit + 4, 64);
    let newestRow: StoredMessage | undefined;
    let lastMessage: StoredMessage | undefined;
    let lastPeerMessage: StoredMessage | undefined;
    let lastMentionMessage: StoredMessage | undefined;
    let scanned = 0;
    let truncated = false;
    const allFound = () =>
      newestRow !== undefined
      && lastMessage !== undefined
      && lastPeerMessage !== undefined
      && (!needMention || lastMentionMessage !== undefined);
    let before: MessageCursor | undefined;
    walk: for (;;) {
      const page = await this.getMessagePage(linkId, { limit: step, ...(before && { before }) });
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const row = page.messages[i]!;
        if (skipId !== undefined && row.id === skipId) continue;
        if (allFound()) break walk;
        if (scanned >= scanLimit) {
          truncated = true;
          break walk;
        }
        scanned++;
        newestRow ??= row;
        const shown = !isHiddenPlsEscrowProtocolMessage(row);
        if (!row.event && !row.groupPay && shown) {
          lastMessage ??= row;
          if (row.sender !== "me") lastPeerMessage ??= row;
        }
        if (needMention && row.mentioned && !row.mentionedByEdit && shown) lastMentionMessage ??= row;
      }
      const oldest = page.messages[0];
      if (!page.more || !oldest || allFound()) break;
      before = { timestamp: oldest.timestamp, id: oldest.id };
    }
    return {
      linkId,
      ...(newestRow && { newestRow }),
      ...(lastMessage && { lastMessage }),
      ...(lastPeerMessage && { lastPeerMessage }),
      ...(lastMentionMessage && { lastMentionMessage }),
      truncated,
    };
  }

  async searchChats(linkIds: readonly string[], query: string): Promise<string[]> {
    if (!linkIds.length || typeof query !== "string" || !normalizeSearchQuery(query)) return [];
    if ((await this.ensureReady()) === "fallback") {
      const hits = new Set<string>();
      for (const id of new Set(linkIds)) {
        if ((await this.fallbackPort.searchMessages(query, { linkId: id, limit: 1 })).messages.length > 0) {
          hits.add(id);
        }
      }
      return linkIds.filter((id) => hits.has(id));
    }
    const candidates = await this.query<string[]>({ op: "searchChats", linkIds: [...linkIds], query });
    if (!candidates.length) return [];
    const hits = new Set<string>();
    for (const id of new Set(candidates)) {
      if ((await this.searchMessages(query, { linkId: id, limit: 1 })).messages.length > 0) {
        hits.add(id);
      }
    }
    return candidates.filter((id) => hits.has(id));
  }

  async getChatSummary(linkId: string): Promise<DesktopChatSummary | undefined> {
    await this.ensureReady();
    const row = await this.query<DesktopChatSummary | null>({ op: "getChatSummary", linkId });
    return row ?? undefined;
  }

  async getAllChatSummaries(): Promise<DesktopChatSummary[]> {
    await this.ensureReady();
    return this.query<DesktopChatSummary[]>({ op: "getAllChatSummaries" });
  }

  async addMessage(message: StoredMessage): Promise<boolean> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.addMessage(message);
    return this.serial(message.linkId, async () => {
      const res = (await this.invoke("message_store_write", {
        space: this.space(),
        messages: [sanitizeMessage(message)],
        onlyIfAbsent: true,
      })) as WriteStoreResponse;
      return res.added;
    });
  }

  async putMessage(message: StoredMessage): Promise<void> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.putMessage(message);
    await this.serial(message.linkId, async () => {
      await this.invoke("message_store_write", {
        space: this.space(),
        messages: [sanitizeMessage(message)],
      });
    });
  }

  async putMessages(messages: readonly StoredMessage[]): Promise<void> {
    if (!messages.length) return;
    if ((await this.ensureReady()) === "fallback") {
      for (const m of messages) await this.fallbackPort.putMessage(m);
      return;
    }
    for (const m of messages) this.keptNewest.delete(m.linkId);
    await this.serial(null, async () => {
      for (let at = 0; at < messages.length; at += MAX_BATCH_ROWS) {
        const chunk = messages.slice(at, at + MAX_BATCH_ROWS).map(sanitizeMessage);
        await this.invoke("message_store_write", { space: this.space(), messages: chunk });
      }
    });
  }

  async updateDelivery(
    linkId: string,
    id: string,
    delivery: NonNullable<StoredMessage["delivery"]>,
    deliveryError?: string,
    extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>,
  ): Promise<void> {
    if ((await this.ensureReady()) === "fallback") {
      return this.fallbackPort.updateDelivery(linkId, id, delivery, deliveryError, extra);
    }
    await this.serial(linkId, async () => {
      const hasResendUntil = !!extra && Object.prototype.hasOwnProperty.call(extra, "resendUntil");
      await this.invoke("message_store_write", {
        space: this.space(),
        deliveryUpdate: {
          linkId,
          id,
          delivery,
          ...(deliveryError !== undefined ? { deliveryError } : {}),
          ...(extra?.via !== undefined ? { via: extra.via } : {}),
          ...(hasResendUntil ? { hasResendUntil: true, resendUntil: extra?.resendUntil ?? null } : {}),
        },
      });
    });
  }

  async patchMessage(
    linkId: string,
    id: string,
    change: (message: StoredMessage) => Partial<StoredMessage> | null,
    relaxed?: boolean,
  ): Promise<StoredMessage | undefined> {
    if ((await this.ensureReady()) === "fallback") {
      return this.fallbackPort.patchMessage(linkId, id, change, relaxed);
    }
    return this.serial(linkId, async () => {
      const current = await this.query<StoredMessage | null>({ op: "getMessage", linkId, id });
      if (!current) return undefined;
      const patch = change(current);
      if (!patch) return undefined;
      const updated: StoredMessage = { ...current, ...patch, linkId: current.linkId, id: current.id };
      await this.invoke("message_store_write", {
        space: this.space(),
        messages: [sanitizeMessage(updated)],
      });
      return structuredClone(updated);
    });
  }

  async patchMessages(
    linkId: string,
    ids: readonly string[],
    change: (message: StoredMessage) => Partial<StoredMessage> | null,
  ): Promise<StoredMessage[]> {
    if ((await this.ensureReady()) === "fallback") {
      return this.fallbackPort.patchMessages(linkId, ids, change);
    }
    if (!ids.length) return [];
    return this.serial(linkId, async () => {
      const currentList: (StoredMessage | undefined)[] = [];
      for (let at = 0; at < ids.length; at += MAX_BATCH_ROWS) {
        const chunk = await this.query<(StoredMessage | null)[]>({
          op: "getMessagesById",
          linkId,
          ids: ids.slice(at, at + MAX_BATCH_ROWS),
        });
        for (const item of chunk) currentList.push(item ?? undefined);
      }
      const updated: StoredMessage[] = [];
      for (const current of currentList) {
        if (!current) continue;
        const patch = change(current);
        if (patch) updated.push({ ...current, ...patch, linkId: current.linkId, id: current.id });
      }
      for (let at = 0; at < updated.length; at += MAX_BATCH_ROWS) {
        await this.invoke("message_store_write", {
          space: this.space(),
          messages: updated.slice(at, at + MAX_BATCH_ROWS).map(sanitizeMessage),
        });
      }
      return updated.map((m) => structuredClone(m));
    });
  }

  async deleteMessage(linkId: string, messageId: string): Promise<void> {
    if ((await this.ensureReady()) === "fallback") return this.fallbackPort.deleteMessage(linkId, messageId);
    await this.serial(linkId, async () => {
      await this.invoke("message_store_delete", { space: this.space(), linkId, messageId });
    });
  }

  async deleteMessagesForLink(linkId: string): Promise<void> {
    if ((await this.ensureReady()) === "fallback") return;
    await this.serial(linkId, async () => {
      await this.invoke("message_store_delete", { space: this.space(), linkId });
    });
  }
}

function normalizeCursor(cursor: MessageCursor): MessageCursor {
  return {
    timestamp: Number.isFinite(cursor.timestamp) ? cursor.timestamp : 0,
    ...(cursor.id !== undefined ? { id: cursor.id } : {}),
  };
}

function normalizeSearchCursor(cursor: MessageSearchCursor): MessageSearchCursor {
  return {
    linkId: cursor.linkId,
    timestamp: Number.isFinite(cursor.timestamp) ? cursor.timestamp : 0,
    id: cursor.id,
  };
}

function sanitizeMessage(message: StoredMessage): StoredMessage {
  if (Number.isFinite(message.timestamp)) return message;
  return { ...message, timestamp: 0 };
}

/**
 * Composes `DesktopSqliteMessageStore` with `idbStoragePort` (for links, groups, services, and settings),
 * migrating legacy IndexedDB `STORES.messages` rows on first boot and falling back cleanly to `idbStoragePort`
 * outside Tauri Desktop.
 */
export function createDesktopSqliteStoragePort(
  options: DesktopSqliteStorageOptions,
): StoragePort & { readonly messageStore: DesktopSqliteMessageStore } {
  const delegate = options.delegate ?? idbStoragePort;
  const msgPort = new DesktopSqliteMessageStore(options);
  return {
    get messageStore() {
      return msgPort;
    },
    getLinks: () => delegate.getLinks(),
    putLink: (link) => delegate.putLink(link),
    patchLink: (linkId, patch, relaxed) => delegate.patchLink(linkId, patch, relaxed),
    updatePeerProofs: (linkId, change) => delegate.updatePeerProofs(linkId, change),
    updateIdentities: (linkId, change) => delegate.updateIdentities(linkId, change),
    pinPeer: (linkId, key, signedSignals) => delegate.pinPeer(linkId, key, signedSignals),
    verifyPeer: (linkId, key) => delegate.verifyPeer(linkId, key),
    async deleteLink(linkId: string): Promise<void> {
      await delegate.deleteLink(linkId);
      await msgPort.deleteMessagesForLink(linkId);
    },
    getMessages: (linkId) => msgPort.getMessages(linkId),
    keepNewest: (limit) => msgPort.keepNewest(limit),
    takeNewest: () => msgPort.takeNewest(),
    hasMessage: (linkId, id) => msgPort.hasMessage(linkId, id),
    getMessage: (linkId, id) => msgPort.getMessage(linkId, id),
    getMessagesById: (linkId, ids) => msgPort.getMessagesById(linkId, ids),
    getMessagePage: (linkId, query) => msgPort.getMessagePage(linkId, query),
    getMessagePageAfter: (linkId, query) => msgPort.getMessagePageAfter(linkId, query),
    getCardMessages: () => msgPort.getCardMessages(),
    getFileMessages: (linkId) => msgPort.getFileMessages(linkId),
    getFramedMessages: (linkId) => msgPort.getFramedMessages(linkId),
    getEscrowBlockMessages: (linkId) => msgPort.getEscrowBlockMessages(linkId),
    findByFileId: (linkId, fileId) => msgPort.findByFileId(linkId, fileId),
    findByPaymentId: (linkId, paymentId, findOptions) => msgPort.findByPaymentId(linkId, paymentId, findOptions),
    findByWireId: (linkId, wireId) => msgPort.findByWireId(linkId, wireId),
    findByReplyTo: (linkId, targetMessageId) => msgPort.findByReplyTo(linkId, targetMessageId),
    searchMessages: (query, searchOptions) => msgPort.searchMessages(query, searchOptions),
    getMessageSummary: (linkId, summaryOptions) => msgPort.getMessageSummary(linkId, summaryOptions),
    addMessage: (message) => msgPort.addMessage(message),
    putMessage: (message) => msgPort.putMessage(message),
    updateDelivery: (linkId, id, delivery, deliveryError, extra) =>
      msgPort.updateDelivery(linkId, id, delivery, deliveryError, extra),
    patchMessage: (linkId, id, change, relaxed) => msgPort.patchMessage(linkId, id, change, relaxed),
    patchMessages: (linkId, ids, change) => msgPort.patchMessages(linkId, ids, change),
    deleteMessage: (linkId, messageId) => msgPort.deleteMessage(linkId, messageId),
    getGroups: () => delegate.getGroups(),
    putGroup: (group, live) => delegate.putGroup(group, live),
    getGroupLive: () => delegate.getGroupLive(),
    putGroupLive: (groupId, live) => delegate.putGroupLive(groupId, live),
    getGroupLight: () => delegate.getGroupLight(),
    putGroupLight: (groupId, light) => delegate.putGroupLight(groupId, light),
    getGroupFrames: () => delegate.getGroupFrames(),
    putGroupFrames: (groupId, put, drop) => delegate.putGroupFrames(groupId, put, drop),
    getCommunitySeqs: () => delegate.getCommunitySeqs(),
    putCommunitySeq: (groupId, seq) => delegate.putCommunitySeq(groupId, seq),
    getGroupsLeft: () => delegate.getGroupsLeft(),
    putGroupLeft: (left) => delegate.putGroupLeft(left),
    deleteGroupLeft: (groupId) => delegate.deleteGroupLeft(groupId),
    async deleteGroup(groupId: string): Promise<void> {
      await delegate.deleteGroup(groupId);
      await msgPort.deleteMessagesForLink(`group:${groupId}`);
    },
    getServices: () => delegate.getServices(),
    putService: (service) => delegate.putService(service),
    deleteService: (serviceId) => delegate.deleteService(serviceId),
    getSettings: () => delegate.getSettings(),
    putSettings: (settings) => delegate.putSettings(settings),
  };
}
