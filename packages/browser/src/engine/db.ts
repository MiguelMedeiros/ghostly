import { emptyIdentityLedger, emptyProofLedger, type GroupMessageFrame, type IdentityLedger, type ProofLedger } from "@ghostly/core";
import { APP_STORAGE_CHAT_INDEX, CARD_INDEX, COMMUNITY_SEQ_RANGE, ESCROW_BLOCK_STAMP, FILE_INDEX, FRAME_INDEX, GROUP_FRAME_RANGE, GROUP_LEFT_RANGE, GROUP_LIGHT_RANGE, GROUP_LIVE_RANGE, PAYMENT_INDEX, REPLY_INDEX, STORES, WIRE_INDEX, communitySeqKey, fileStore, groupFrameKey, groupLeftKey, groupLightKey, groupLiveKey, store, wrap, committed, openDb } from "../shared/idb";
import { removeFileBytes } from "../shared/fileBytes";
import { withoutFrame } from "../shared/messageChanges";
import { carriesEscrowBlock, ESCROW_BLOCK_INDEX_VERSION, isHiddenPlsEscrowProtocolMessage } from "../shared/plsEscrowFilter";
import type { CommunitySeq, GroupLight, GroupLive, MessagePage, Settings, StoredGroup, StoredLeftCommunity, StoredLink, StoredMessage, StoredService } from "../shared/types";
import { openRow, openRows, RowSeals, sealRow } from "./sealedRows";
import {
  messageMatchesSearch,
  normalizeSearchQuery,
  type ChatMessageSummary,
  type FindByPaymentOptions,
  type MessagePageAfterQuery,
  type MessagePageQuery,
  type MessageSearchCursor,
  type MessageSearchPage,
  type MessageSummaryOptions,
  type SearchMessagesOptions,
  type StoragePort,
} from "./storagePort";

export type {
  ChatMessageSummary,
  FindByPaymentOptions,
  MessageCursor,
  MessagePageAfterQuery,
  MessagePageQuery,
  MessageSearchCursor,
  MessageSearchPage,
  MessageSummaryOptions,
  SearchMessagesOptions,
  StoragePort,
} from "./storagePort";

const DEFAULT_SUMMARY_SCAN = 256;

const byMessageOrder = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The newest `count` rows of an index range, newest first: one descending read where IndexedDB has it (the options
 * that came with `getAllRecords`), else a cursor from the end.
 */
function newestMessages(index: IDBIndex, query: IDBKeyRange, count: number): Promise<StoredMessage[]> {
  if (typeof (index as { getAllRecords?: unknown }).getAllRecords === "function") {
    const descending = index as unknown as { getAll(options: { query: IDBKeyRange; count: number; direction: IDBCursorDirection }): IDBRequest<StoredMessage[]> };
    return wrap(descending.getAll({ query, count, direction: "prev" }));
  }
  return new Promise((resolve, reject) => {
    const rows: StoredMessage[] = [];
    const request = index.openCursor(query, "prev");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) rows.push(cursor.value as StoredMessage);
      if (!cursor || rows.length >= count) resolve(rows);
      else cursor.continue();
    };
  });
}

/** A write that waits for no disk sync of its own (in a browser, the engine's default already; on Node, the CLI's store). */
const RELAXED: IDBTransactionOptions = { durability: "relaxed" };

const CHANGED = Symbol("changed");

/**
 * While on (`keepNewest`), each whole history read (`getMessages`) keeps its newest rows as the engine's `messagePage`
 * hands them, so a reader of that page right after the engine's start (the CLI's event check) reads nothing again: at 200
 * chats of 300 messages that second read was a fifth of a one-shot command. Kept only when no write of that history
 * was on its way while it was read, and dropped by the next one (`written`).
 */
let keepLimit = 0;
const keptNewest = new Map<string, MessagePage>();
/** Per chat or group, its message writes started and ended; and the writes still on their way. */
const writeTurns = new Map<string, number>();
const writesOn = new Map<string, number>();

/** Runs a write of a history's rows: what was kept of it is dropped as the write starts and as it ends. */
async function written<T>(linkId: string, write: () => Promise<T>): Promise<T> {
  const turn = (on: number) => {
    writeTurns.set(linkId, (writeTurns.get(linkId) ?? 0) + 1);
    writesOn.set(linkId, (writesOn.get(linkId) ?? 0) + on);
    if (!writesOn.get(linkId)) writesOn.delete(linkId);
    keptNewest.delete(linkId);
  };
  turn(1);
  try { return await write(); } finally { turn(-1); }
}

/** The newest rows of a whole history or tip-page read (in `getMessages`' order), kept as its page would read them. */
function keepPage(linkId: string, turn: number | undefined, messages: StoredMessage[], more = messages.length > keepLimit): void {
  // A row with no time is not in the time index the page reads: the page and the history would differ.
  if (writeTurns.get(linkId) !== turn || writesOn.has(linkId) || !messages.every(m => Number.isFinite(m.timestamp))) { keptNewest.delete(linkId); return; }
  // A copy, without the frames, as the engine's `messagePage` hands them: the engine keeps working on the rows it read.
  keptNewest.set(linkId, {
    messages: structuredClone(messages.slice(-keepLimit).map(withoutFrame)),
    more: more || messages.length > keepLimit,
  });
}

/**
 * A chat's pinned key, for the transaction that checks and changes it, and the seals of the keys that change writes.
 * Sealed (the data key is set), it is opened before the transaction, and holds inside it only while the row still has
 * the sealed value that was opened: `CHANGED` otherwise.
 */
async function pinnedKey(linkId: string, key: string) {
  const seals = new RowSeals();
  if (!seals.on) return { seals, pinned: (link?: StoredLink) => link?.pairedPeerKey };
  const seen = await wrap<StoredLink | undefined>((await store(STORES.links, "readonly")).get(linkId));
  const opened = await openRow(STORES.links, seen);
  await seals.prepare(STORES.links, [{ id: linkId, pairedPeerKey: key, peerTrust: { verifiedKey: key } }, { id: linkId, peerTrust: { verifiedKey: opened?.pairedPeerKey } }]);
  const then = JSON.stringify(seen?.pairedPeerKey);
  return { seals, pinned: (link?: StoredLink): string | undefined | typeof CHANGED => (JSON.stringify(link?.pairedPeerKey) === then ? opened?.pairedPeerKey : CHANGED) };
}

/** A chat's or group's keys, in the messages store and in the escrow index alike: from `[linkId]` to `[linkId, []]`. */
const historyRange = (linkId: string): IDBKeyRange => IDBKeyRange.bound([linkId], [linkId, []]);

/**
 * The escrow index's stamp (`ESCROW_BLOCK_STAMP` in `STORES.escrowBlocks`): the `ESCROW_BLOCK_INDEX_VERSION` it was built
 * under, whether its build finished, and the build that wrote it.
 */
interface EscrowBlockStamp { version: number; built: boolean; run: string }

/**
 * Puts `row` in the escrow index (`STORES.escrowBlocks`) or takes it out, by `carriesEscrowBlock`, in the transaction
 * that writes it: every write of the messages store below goes through here or `reindexEscrowBlock`, so the index
 * follows the rows whoever writes them through this store (the engine, device sync, the companion, a group's payment
 * notes placed again).
 */
function indexEscrowBlock(index: IDBObjectStore, row: StoredMessage): IDBRequest {
  const key = [row.linkId, row.id];
  return carriesEscrowBlock(row) ? index.put(1, key) : index.delete(key);
}

/** `indexEscrowBlock` for a row rewritten from `before`, read in the same transaction: only when it changes side. */
function reindexEscrowBlock(index: IDBObjectStore, before: StoredMessage, row: StoredMessage): void {
  if (carriesEscrowBlock(before) !== carriesEscrowBlock(row)) indexEscrowBlock(index, row);
}

/** A chat's or a group's whole history and its rows in the escrow index, each by key range, in one transaction. */
function deleteHistory(linkId: string): Promise<void> {
  return written(linkId, async () => {
    const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
    tx.objectStore(STORES.messages).delete(historyRange(linkId));
    await committed(tx.objectStore(STORES.escrowBlocks).delete(historyRange(linkId)));
  });
}

/** Rows the escrow index is built from per transaction (`step`): a long history is built in steps, with writes going on between. */
export const ESCROW_INDEX_BUILD = { step: 2_000 };
let escrowBuild: Promise<void> | null = null;

/**
 * Builds the escrow index from the messages store, as a database from before version 19, a restored backup (which carries
 * none), "Clear all data" or another `ESCROW_BLOCK_INDEX_VERSION` leave it: emptied and stamped as this run's, then
 * filled a step of rows at a time in key order, each step a transaction of its own. A write between steps keeps its row
 * in step itself, and a row a later step reads is read as it stands then. Stamped built by the last step, and only while
 * the stamp is still this run's: one cleared meanwhile stays unbuilt, for the next read to build again.
 */
function buildEscrowIndex(): Promise<void> {
  escrowBuild ??= (async () => {
    const run = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const stamp: EscrowBlockStamp = { version: ESCROW_BLOCK_INDEX_VERSION, built: false, run };
    const start = (await openDb()).transaction(STORES.escrowBlocks, "readwrite");
    start.objectStore(STORES.escrowBlocks).clear();
    await committed(start.objectStore(STORES.escrowBlocks).put(stamp, ESCROW_BLOCK_STAMP));
    const step = ESCROW_INDEX_BUILD.step;
    let after: IDBValidKey | null = null;
    for (let done = false, ours = true; ours && !done;) {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
      const index = tx.objectStore(STORES.escrowBlocks);
      const now = index.get(ESCROW_BLOCK_STAMP);
      now.onsuccess = () => {
        if ((now.result as EscrowBlockStamp | undefined)?.run !== run) { ours = false; return; }
        const read = tx.objectStore(STORES.messages).getAll(after === null ? null : IDBKeyRange.lowerBound(after, true), step);
        read.onsuccess = () => {
          const rows = read.result as StoredMessage[];
          // Emptied by this run, the index holds only what writes since put in (and took out again) for their own rows.
          for (const row of rows) if (carriesEscrowBlock(row)) index.put(1, [row.linkId, row.id]);
          if (rows.length) after = [rows[rows.length - 1]!.linkId, rows[rows.length - 1]!.id];
          if (rows.length < step) { done = true; index.put({ ...stamp, built: true } satisfies EscrowBlockStamp, ESCROW_BLOCK_STAMP); }
        };
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("The escrow index could not be built"));
      });
    }
  })().finally(() => { escrowBuild = null; });
  return escrowBuild;
}

/**
 * Durable local state of the browser peer. Identity seeds live here the same
 * way Desktop keeps them in its WebView storage: local to this profile, never
 * published. Network presence is not stored; it only exists while the engine runs.
 */
export const db: StoragePort = {
  async getLinks(): Promise<StoredLink[]> {
    return openRows(STORES.links, await wrap((await store(STORES.links, "readonly")).getAll()));
  },
  async putLink(link: StoredLink): Promise<void> {
    const row = await sealRow(STORES.links, link);
    const tx = (await openDb()).transaction(STORES.links, "readwrite");
    tx.objectStore(STORES.links).put(row);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Link storage failed"));
    });
  },
  /** `relaxed`: for what a power cut may cost (a round trip, a note made again later), no disk sync of its own. */
  async patchLink(linkId: string, patch: Partial<StoredLink>, relaxed = false): Promise<void> {
    // Sealed before the transaction opens: one that waits for WebCrypto commits. What the patch leaves stays as stored.
    const sealed = await sealRow(STORES.links, { ...patch, id: linkId });
    const tx = (await openDb()).transaction(STORES.links, "readwrite", relaxed ? RELAXED : undefined);
    const links = tx.objectStore(STORES.links);
    const request = links.get(linkId);
    request.onsuccess = () => { if (!request.result) { tx.abort(); return; } links.put({ ...request.result, ...sealed }); };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Link unavailable"));
    });
  },
  async updatePeerProofs(linkId: string, change: (ledger: ProofLedger) => ProofLedger): Promise<ProofLedger> {
    const tx = (await openDb()).transaction(STORES.links, "readwrite");
    const links = tx.objectStore(STORES.links);
    let result: ProofLedger;
    let failure: unknown;
    const request = links.get(linkId);
    request.onsuccess = () => {
      try {
        const link = request.result as StoredLink | undefined;
        if (!link?.pairedPeerKey) throw new Error("Confirmed conversation unavailable");
        result = change(link.peerProofs ?? emptyProofLedger());
        links.put({ ...link, peerProofs: result });
      } catch (e) { failure = e; tx.abort(); }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(failure ?? tx.error ?? new Error("Proof storage failed"));
    });
    return result!;
  },
  /** Read-transform-write of a chat's identity ledger in one transaction, keeping every other field. */
  async updateIdentities(linkId: string, change: (ledger: IdentityLedger) => IdentityLedger): Promise<IdentityLedger> {
    const tx = (await openDb()).transaction(STORES.links, "readwrite");
    const links = tx.objectStore(STORES.links);
    let result: IdentityLedger;
    let failure: unknown;
    const request = links.get(linkId);
    request.onsuccess = () => {
      try {
        const link = request.result as StoredLink | undefined;
        if (!link?.profile) throw new Error("Paired chat unavailable");
        result = change(link.identities ?? emptyIdentityLedger());
        links.put({ ...link, identities: result });
      } catch (e) { failure = e; tx.abort(); }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(failure ?? tx.error ?? new Error("Identity storage failed"));
    });
    return result!;
  },
  async pinPeer(linkId: string, key: string, signedSignals = false): Promise<void> {
    const { seals, pinned } = await pinnedKey(linkId, key);
    const tx = (await openDb()).transaction(STORES.links, "readwrite");
    const links = tx.objectStore(STORES.links);
    const request = links.get(linkId);
    request.onsuccess = () => {
      const link = request.result as StoredLink | undefined;
      const before = pinned(link);
      if (!link?.participationSeed || before === CHANGED || (before && before !== key)) { tx.abort(); return; }
      links.put(seals.row(STORES.links, { ...link, peerTrust: link.peerTrust ?? { version: 1, verifiedKey: before }, pairedPeerKey: key, requireSignedSignals: link.requireSignedSignals || signedSignals, inviteCode: undefined }));
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Invitation already consumed or unavailable"));
    });
  },
  async verifyPeer(linkId: string, key: string): Promise<void> {
    const { seals, pinned } = await pinnedKey(linkId, key);
    const tx = (await openDb()).transaction(STORES.links, "readwrite");
    const links = tx.objectStore(STORES.links);
    const request = links.get(linkId);
    request.onsuccess = () => {
      const link = request.result as StoredLink | undefined;
      if (!link?.pairedPeerKey || pinned(link) !== key) { tx.abort(); return; }
      links.put(seals.row(STORES.links, { ...link, peerTrust: { version: 1, verifiedKey: key, verifiedAt: Date.now() } }));
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Contact changed or verification could not be saved"));
    });
  },
  async deleteLink(linkId: string): Promise<void> {
    await committed((await store(STORES.links, "readwrite")).delete(linkId));
    // By key range, inside IndexedDB: a chat of many rows builds no key list and no request per row on this thread.
    await deleteHistory(linkId);
    await fileStore.deleteForLink(linkId);
    await removeFileBytes(`${linkId}-in-`);
    await removeFileBytes(`${linkId}-out-`);
    // What mini-apps kept for this chat (WISP 1200 § Permissions: storage per app and per chat) is the chat's. The key is
    // (app, scope, key): the chat's index finds each app's first row, one range takes that app's rows of the chat, and the
    // cursor goes on to the next app's (the deleted rows are no longer in the index). One step per app, not per row.
    const appStorage = await store(STORES.appStorage, "readwrite");
    await new Promise<void>((resolve, reject) => {
      appStorage.transaction.oncomplete = () => resolve();
      appStorage.transaction.onerror = appStorage.transaction.onabort = () => reject(appStorage.transaction.error ?? new Error("App storage failed"));
      const request = appStorage.index(APP_STORAGE_CHAT_INDEX).openKeyCursor(IDBKeyRange.only(linkId));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const [ref] = cursor.primaryKey as [string, string, string];
        appStorage.delete(IDBKeyRange.bound([ref, linkId], [ref, linkId, []]));
        cursor.continue();
      };
    });
  },

  /**
   * A chat's whole history, by time. Read by its key range (every key is `[linkId, id]`, ids are strings: from `[linkId]`
   * to `[linkId, []]`), the same rows in the same order as the `byLink` index has them, without looking each one up
   * again: in the CLI's store (fake-indexeddb) that lookup cost 4-9 times the read itself.
   */
  async getMessages(linkId: string): Promise<StoredMessage[]> {
    const turn = writeTurns.get(linkId);
    const messages = await openRows(STORES.messages, await wrap<StoredMessage[]>((await store(STORES.messages, "readonly")).getAll(IDBKeyRange.bound([linkId], [linkId, []]))));
    messages.sort((a, b) => a.timestamp - b.timestamp);
    if (keepLimit) keepPage(linkId, turn, messages);
    return messages;
  },
  /**
   * From now on, each whole history read keeps its newest `limit` rows for `takeNewest` (0: none, and what was kept
   * goes). Only the CLI's engine keeps them, for its start.
   */
  keepNewest(limit: number): void {
    keepLimit = limit;
    keptNewest.clear();
  },
  /** What was kept of the histories read whole (`keepNewest`), by chat or group, still as stored; keeping stops. */
  takeNewest(): Map<string, MessagePage> {
    const kept = new Map(keptNewest);
    keepLimit = 0;
    keptNewest.clear();
    return kept;
  },
  /** Whether the chat has a message with this id. */
  async hasMessage(linkId: string, id: string): Promise<boolean> {
    return (await wrap((await store(STORES.messages, "readonly")).getKey([linkId, id]))) !== undefined;
  },
  async getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> {
    return openRow(STORES.messages, await wrap((await store(STORES.messages, "readonly")).get([linkId, id])));
  },
  /**
   * These rows of a chat, in the order asked (undefined where none is), in one transaction: in the CLI's store
   * (fake-indexeddb) each transaction waiting at once is checked against all the others, so one per row costs the square.
   */
  async getMessagesById(linkId: string, ids: readonly string[]): Promise<(StoredMessage | undefined)[]> {
    if (!ids.length) return [];
    const messages = await store(STORES.messages, "readonly");
    const rows = await Promise.all(ids.map(id => wrap<StoredMessage | undefined>(messages.get([linkId, id]))));
    return openRows(STORES.messages, rows);
  },
  /**
   * The newest `limit` messages of a chat before `before` (or, when `after` is given, the oldest `limit` after `after`
   * and before `before`), oldest first, in `getMessages`' order (time, then id), and whether more remain. Reads those
   * rows only: a long chat's first page costs what a short one's does.
   */
  async getMessagePage(linkId: string, { limit, before, after }: MessagePageQuery): Promise<MessagePage> {
    if (after !== undefined) return db.getMessagePageAfter(linkId, { limit, before, after });
    const turn = writeTurns.get(linkId);
    const range = IDBKeyRange.bound([linkId, -Infinity], [linkId, before?.timestamp ?? Infinity], false, !!before && before.id === undefined);
    // Messages of `before`'s time from it on are in the range but not before it: read past them.
    const kept = (m: StoredMessage) => !(before?.id !== undefined && m.timestamp === before.timestamp && m.id >= before.id);
    // `before` itself is one of them when it is a message: read one more from the start, or each page reads twice.
    for (let want = limit + (before?.id !== undefined ? 2 : 1); ;) {
      const newest = await newestMessages((await store(STORES.messages, "readonly")).index("byLinkTime"), range, want);
      const page = newest.filter(kept);
      if (page.length > limit || newest.length < want) {
        const messages = await openRows(STORES.messages, page.slice(0, limit).reverse());
        const more = page.length > limit;
        if (keepLimit && !before && limit >= keepLimit) keepPage(linkId, turn, messages, more);
        return { messages, more };
      }
      want += newest.length - page.length;
    }
  },
  /**
   * The oldest `limit` messages of a chat after `after` (and before `before`, when given), oldest first, and whether
   * newer ones remain in that window. Reads those rows only: a bot that reads what came since its last message costs
   * a page, where reading the whole history and cutting it cost 94 ms of the daemon's time a call at 7,000 messages.
   */
  async getMessagePageAfter(linkId: string, { limit, before, after }: MessagePageAfterQuery): Promise<MessagePage> {
    const upper = before?.timestamp ?? Infinity;
    // A window with nothing in it (crossed, or one time both ends leave out): IndexedDB refuses such a range.
    if (after.timestamp > upper || (after.timestamp === upper && (after.id === undefined || before?.id === undefined))) return { messages: [], more: false };
    const range = IDBKeyRange.bound([linkId, after.timestamp], [linkId, upper], after.id === undefined, !!before && before.id === undefined);
    // Messages of `after`'s time up to it, and of `before`'s from it on, are in the range but not in the window.
    const kept = (m: StoredMessage) => !(after.id !== undefined && m.timestamp === after.timestamp && m.id <= after.id)
      && !(before?.id !== undefined && m.timestamp === before.timestamp && m.id >= before.id);
    // `after` itself is one of them when it is a message: read one more from the start, or each page reads twice.
    for (let want = limit + (after.id !== undefined ? 2 : 1); ;) {
      const oldest = await wrap<StoredMessage[]>((await store(STORES.messages, "readonly")).index("byLinkTime").getAll(range, want));
      const page = oldest.filter(kept);
      if (page.length > limit || oldest.length < want) {
        return { messages: await openRows(STORES.messages, page.slice(0, limit)), more: page.length > limit };
      }
      want += oldest.length - page.length;
    }
  },
  /**
   * Every message of this profile that carries a task, a routine or a usage card, from every chat and group, oldest first (time,
   * then id). Reads the card index only (`CARD_INDEX`): no chat's history is read, however long. The index follows the
   * rows, so an edit's card, a deleted message and a deleted chat or group are in step with no bookkeeping.
   */
  async getCardMessages(): Promise<StoredMessage[]> {
    const index = (await store(STORES.messages, "readonly")).index(CARD_INDEX);
    const kinds = await Promise.all(["task", "routine", "usage"].map((kind) => wrap<StoredMessage[]>(index.getAll(kind))));
    return (await openRows(STORES.messages, kinds.flat())).sort(byMessageOrder);
  },
  /**
   * A chat's or a group's messages that carry a file, by time (then id), as `getMessages` has them. Reads the file index
   * only (`FILE_INDEX`): a chat of thousands of texts and a few files costs the files.
   */
  async getFileMessages(linkId: string): Promise<StoredMessage[]> {
    const index = (await store(STORES.messages, "readonly")).index(FILE_INDEX);
    const messages = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.bound([linkId], [linkId, []]))));
    return messages.sort(byMessageOrder);
  },
  /**
   * A group's rows that hold the frame their message came in (`StoredMessage.frame`), by time (then id), as
   * `getMessages` has them. Reads the frame index only (`FRAME_INDEX`): a group keeps the frames of its newest messages
   * alone (`GROUP_LIMITS.relay`), so 50,000 rows cost the few hundred that hold one.
   */
  async getFramedMessages(linkId: string): Promise<StoredMessage[]> {
    const index = (await store(STORES.messages, "readonly")).index(FRAME_INDEX);
    const messages = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.bound([linkId], [linkId, []]))));
    return messages.sort(byMessageOrder);
  },
  /**
   * A chat's or a group's rows that `carriesEscrowBlock` accepts, in `getMessages`' order, read through the escrow index
   * (`STORES.escrowBlocks`): an escrow list without a chat reads the rows that carry an escrow or a listing, not every
   * history whole. An index not built yet, or built under another `ESCROW_BLOCK_INDEX_VERSION`, is built from the
   * messages first; one a clear took away meanwhile has the history read whole instead, as a store without the index is.
   */
  async getEscrowBlockMessages(linkId: string): Promise<StoredMessage[]> {
    for (let built = false; ; built = true) {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readonly");
      const index = tx.objectStore(STORES.escrowBlocks);
      const stamp = await wrap<EscrowBlockStamp | undefined>(index.get(ESCROW_BLOCK_STAMP));
      if (stamp?.version === ESCROW_BLOCK_INDEX_VERSION && stamp.built) {
        // Keys in key order, the rows read by them, then by time: the order `getMessages` reads them in.
        const keys = await wrap(index.getAllKeys(historyRange(linkId)));
        const messages = tx.objectStore(STORES.messages);
        const rows = await Promise.all(keys.map((key) => wrap<StoredMessage | undefined>(messages.get(key))));
        const listed = await openRows(STORES.messages, rows.filter((row): row is StoredMessage => !!row && carriesEscrowBlock(row)));
        return listed.sort((a, b) => a.timestamp - b.timestamp);
      }
      if (built) break;
      await buildEscrowIndex();
    }
    return (await db.getMessages(linkId)).filter((row) => carriesEscrowBlock(row));
  },
  /**
   * Point lookup of the message carrying `fileId` in `linkId`, via `FILE_INDEX` (`["linkId", "file.id"]`). Reads only
   * the matching index entries, never the chat's whole history.
   */
  async findByFileId(linkId: string, fileId: string): Promise<StoredMessage | undefined> {
    const index = (await store(STORES.messages, "readonly")).index(FILE_INDEX);
    const rows = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.only([linkId, fileId]))));
    return rows.sort(byMessageOrder)[0];
  },
  /**
   * Point lookup of the message carrying `paymentId` in `linkId`, via `PAYMENT_INDEX` (`["linkId", "paymentId"]`).
   * Optional `options.sender` filters when both sides used the same wire payment id in one chat.
   */
  async findByPaymentId(linkId: string, paymentId: string, options?: FindByPaymentOptions): Promise<StoredMessage | undefined> {
    const index = (await store(STORES.messages, "readonly")).index(PAYMENT_INDEX);
    const rows = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.only([linkId, paymentId]))));
    const filtered = options?.sender ? rows.filter((m) => m.sender === options.sender) : rows;
    return filtered.sort(byMessageOrder)[0];
  },
  /**
   * Indexed lookup of all messages in `linkId` whose `wireId` matches, ordered by `(timestamp, id)`, via `WIRE_INDEX`
   * (`["linkId", "wireId"]`). Returns both `me_` and `peer_` rows when present.
   */
  async findByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> {
    const index = (await store(STORES.messages, "readonly")).index(WIRE_INDEX);
    const rows = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.only([linkId, wireId]))));
    return rows.sort(byMessageOrder);
  },
  /**
   * Indexed lookup of all replies in `linkId` whose `replyTo.messageId` equals `targetMessageId`, ordered by
   * `(timestamp, id)`, via `REPLY_INDEX` (`["linkId", "replyTo.messageId"]`).
   */
  async findByReplyTo(linkId: string, targetMessageId: string): Promise<StoredMessage[]> {
    const index = (await store(STORES.messages, "readonly")).index(REPLY_INDEX);
    const rows = await openRows(STORES.messages, await wrap<StoredMessage[]>(index.getAll(IDBKeyRange.only([linkId, targetMessageId]))));
    return rows.sort(byMessageOrder);
  },
  /**
   * Bounded, cursor-paginated text search walking `byLinkTime` newest-first without loading whole chat histories.
   * Distinct scopes (when neither `linkId` nor `linkIds` is passed) are discovered by jumping across `byLink` with
   * strict lower bounds so `fake-indexeddb` / `SqlTree` never walks every row of a scope just to find the next scope.
   */
  async searchMessages(query: string, options: SearchMessagesOptions): Promise<MessageSearchPage> {
    const normalized = normalizeSearchQuery(query);
    const { limit, cursor, maxScan } = options;
    if (!normalized || !Number.isFinite(limit) || limit < 1 || (maxScan !== undefined && (!Number.isFinite(maxScan) || maxScan < 1))) {
      return { messages: [] };
    }
    let fixedScopes: readonly string[] | undefined;
    if (options.linkId !== undefined) {
      if (cursor && cursor.linkId !== options.linkId) return { messages: [] };
      fixedScopes = [options.linkId];
    } else if (options.linkIds !== undefined) {
      const unique = [...new Set(options.linkIds)];
      if (!cursor) fixedScopes = unique;
      else {
        const start = unique.indexOf(cursor.linkId);
        if (start < 0) return { messages: [] };
        fixedScopes = unique.slice(start);
      }
    }
    if (fixedScopes && !fixedScopes.length) return { messages: [] };

    const matches: StoredMessage[] = [];
    let scanned = 0;
    let lastInspected: MessageSearchCursor | undefined;
    let stopped = false;

    const tx = (await openDb()).transaction(STORES.messages, "readonly");
    const messagesStore = tx.objectStore(STORES.messages);
    const byLink = messagesStore.index("byLink");
    const byLinkTime = messagesStore.index("byLinkTime");

    await new Promise<void>((resolve, reject) => {
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Message search failed"));
      const walkScopes = (scopes: readonly string[], at: number) => {
        if (at >= scopes.length) { resolve(); return; }
        const scopeId = scopes[at]!;
        const bound = cursor && at === 0 && cursor.linkId === scopeId ? cursor : undefined;
        const range = IDBKeyRange.bound([scopeId, -Infinity], [scopeId, bound ? bound.timestamp : Infinity]);
        const request = byLinkTime.openCursor(range, "prev");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cur = request.result;
          if (!cur) { walkScopes(scopes, at + 1); return; }
          const row = cur.value as StoredMessage;
          if (bound && row.timestamp === bound.timestamp && row.id >= bound.id) {
            cur.continue();
            return;
          }
          if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
            stopped = true;
            resolve();
            return;
          }
          scanned++;
          lastInspected = { linkId: scopeId, timestamp: row.timestamp, id: row.id };
          if (messageMatchesSearch(row, normalized)) matches.push(row);
          cur.continue();
        };
      };
      if (fixedScopes) { walkScopes(fixedScopes, 0); return; }
      const discovered: string[] = [];
      const discover = (range: IDBKeyRange | null) => {
        const request = byLink.openKeyCursor(range, "next");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cur = request.result;
          if (!cur) { walkScopes(discovered, 0); return; }
          const key = String(cur.key);
          discovered.push(key);
          discover(IDBKeyRange.lowerBound(key, true));
        };
      };
      discover(cursor ? IDBKeyRange.lowerBound(cursor.linkId, false) : null);
    });

    const opened = await openRows(STORES.messages, matches);
    return stopped && lastInspected ? { messages: opened, nextCursor: lastInspected } : { messages: opened };
  },
  /**
   * Reads summary metadata (`newestRow`, `lastMessage`, `lastPeerMessage`, `lastMentionMessage`) from the newest rows
   * of `linkId` back on `byLinkTime`, stopping as soon as all requested marks are found or `scanLimit` rows are read.
   */
  async getMessageSummary(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary> {
    const needMention = options?.needMention ?? linkId.startsWith("group:");
    const skipId = options?.skipId;
    const scanLimit = options?.scanLimit ?? DEFAULT_SUMMARY_SCAN;
    const index = (await store(STORES.messages, "readonly")).index("byLinkTime");
    let newestRow: StoredMessage | undefined;
    let lastMessage: StoredMessage | undefined;
    let lastPeerMessage: StoredMessage | undefined;
    let lastMentionMessage: StoredMessage | undefined;
    let scanned = 0;
    let truncated = false;

    await new Promise<void>((resolve, reject) => {
      const request = index.openCursor(IDBKeyRange.bound([linkId, -Infinity], [linkId, Infinity]), "prev");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(); return; }
        const row = cursor.value as StoredMessage;
        if (skipId !== undefined && row.id === skipId) { cursor.continue(); return; }
        const allFound = () =>
          newestRow !== undefined
          && lastMessage !== undefined
          && lastPeerMessage !== undefined
          && (!needMention || lastMentionMessage !== undefined);
        if (allFound()) { resolve(); return; }
        if (scanned >= scanLimit) { truncated = true; resolve(); return; }
        scanned++;
        newestRow ??= row;
        if (!row.event && !row.groupPay && !isHiddenPlsEscrowProtocolMessage(row)) {
          lastMessage ??= row;
          if (row.sender !== "me") lastPeerMessage ??= row;
        }
        if (needMention && row.mentioned && !row.mentionedByEdit && !isHiddenPlsEscrowProtocolMessage(row)) {
          lastMentionMessage ??= row;
        }
        if (allFound()) { resolve(); return; }
        cursor.continue();
      };
    });

    const [openedNewest, openedLast, openedPeer, openedMention] = await Promise.all([
      newestRow ? openRow(STORES.messages, newestRow) : undefined,
      lastMessage ? openRow(STORES.messages, lastMessage) : undefined,
      lastPeerMessage ? openRow(STORES.messages, lastPeerMessage) : undefined,
      lastMentionMessage ? openRow(STORES.messages, lastMentionMessage) : undefined,
    ]);
    return {
      linkId,
      ...(openedNewest && { newestRow: openedNewest }),
      ...(openedLast && { lastMessage: openedLast }),
      ...(openedPeer && { lastPeerMessage: openedPeer }),
      ...(openedMention && { lastMentionMessage: openedMention }),
      truncated,
    };
  },
  /** Returns false when the message was already stored. */
  addMessage(message: StoredMessage): Promise<boolean> {
    return written(message.linkId, async () => {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
      const messages = tx.objectStore(STORES.messages);
      let added = false;
      const request = messages.getKey([message.linkId, message.id]);
      request.onsuccess = () => {
        if (request.result !== undefined) return;
        messages.put(message);
        // A new row has no entry to take out: only one that carries a block writes to the index.
        if (carriesEscrowBlock(message)) indexEscrowBlock(tx.objectStore(STORES.escrowBlocks), message);
        added = true;
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Message storage failed"));
      });
      return added;
    });
  },
  /** Writes a message whether or not it is there: lines of history that change as what they tell changes. */
  async putMessage(message: StoredMessage): Promise<void> {
    await written(message.linkId, async () => {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
      tx.objectStore(STORES.messages).put(message);
      await committed(indexEscrowBlock(tx.objectStore(STORES.escrowBlocks), message));
    });
  },
  updateDelivery(linkId: string, id: string, delivery: NonNullable<StoredMessage["delivery"]>, deliveryError?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>): Promise<void> {
    return written(linkId, async () => {
      // `sent` and `delivered` are relaxed (written, with no disk sync of their own): a mark lost to a power cut is made
      // again, the outbox sends what is not `delivered` once more under the same id and the receipt comes back.
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite", delivery === "sent" || delivery === "delivered" ? RELAXED : undefined);
      const messages = tx.objectStore(STORES.messages);
      const request = messages.get([linkId, id]);
      request.onsuccess = () => {
        const message = request.result as StoredMessage | undefined;
        // Receipts are terminal; timeout/disconnect/send races cannot undo them.
        // Do not resurrect deleted messages or attach new states to old history.
        if (!message?.delivery || message.delivery === "delivered") return;
        // What the row already says is not written again (a text going out is marked `sending` as it is stored, then
        // again as it goes): each write is the whole row, and on Node a disk sync.
        const same = message.delivery === delivery && message.deliveryError === deliveryError
          && Object.entries(extra ?? {}).every(([key, value]) => message[key as keyof StoredMessage] === value);
        if (same) return;
        const row = { ...message, ...extra, delivery, deliveryError };
        messages.put(row);
        reindexEscrowBlock(tx.objectStore(STORES.escrowBlocks), message, row);
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Receipt storage failed"));
      });
    });
  },
  /**
   * Changes one message row in place, in one transaction: `change` sees the row as stored and gives the fields to
   * set (`null`: leave it). A row that is not there is not made. Used for what the delivery states do not carry
   * (the message's details record), on rows in any state. `relaxed`: for what can be made again or is only a note
   * (a receipt's mark, the details record), written with no disk sync of its own.
   */
  patchMessage(linkId: string, id: string, change: (message: StoredMessage) => Partial<StoredMessage> | null, relaxed = false): Promise<StoredMessage | undefined> {
    return written(linkId, async () => {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite", relaxed ? RELAXED : undefined);
      const messages = tx.objectStore(STORES.messages);
      const request = messages.get([linkId, id]);
      let result: StoredMessage | undefined;
      request.onsuccess = () => {
        const message = request.result as StoredMessage | undefined;
        if (!message) return;
        const patch = change(message);
        if (!patch) return;
        result = { ...message, ...patch };
        messages.put(result);
        reindexEscrowBlock(tx.objectStore(STORES.escrowBlocks), message, result);
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Message storage failed"));
      });
      return result;
    });
  },
  /**
   * `patchMessage` on these rows of one history, all in one transaction: one disk sync for all of them. Resolves to
   * the rows changed, in the order of `ids`.
   */
  patchMessages(linkId: string, ids: readonly string[], change: (message: StoredMessage) => Partial<StoredMessage> | null): Promise<StoredMessage[]> {
    return written(linkId, async () => {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
      const messages = tx.objectStore(STORES.messages);
      const results: (StoredMessage | undefined)[] = [];
      ids.forEach((id, i) => {
        const request = messages.get([linkId, id]);
        request.onsuccess = () => {
          const message = request.result as StoredMessage | undefined;
          const patch = message && change(message);
          if (!patch) return;
          messages.put((results[i] = { ...message, ...patch }));
          reindexEscrowBlock(tx.objectStore(STORES.escrowBlocks), message, results[i]!);
        };
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Message storage failed"));
      });
      return results.filter((row): row is StoredMessage => !!row);
    });
  },
  async deleteMessage(linkId: string, messageId: string): Promise<void> {
    await written(linkId, async () => {
      const tx = (await openDb()).transaction([STORES.messages, STORES.escrowBlocks], "readwrite");
      tx.objectStore(STORES.messages).delete([linkId, messageId]);
      await committed(tx.objectStore(STORES.escrowBlocks).delete([linkId, messageId]));
    });
  },

  async getGroups(): Promise<StoredGroup[]> {
    return openRows(STORES.groups, await wrap((await store(STORES.groups, "readonly")).getAll()));
  },
  /**
   * `live`: the group's small row (`GroupLive`) in the same transaction, or `null` to delete it. It holds none of the
   * fields the encrypted profile seals; the record's are sealed before the transaction opens. The record holds the
   * group's pin and deletions for everyone again: their row (`GroupLight`) goes.
   */
  async putGroup(group: StoredGroup, live?: GroupLive | null): Promise<void> {
    const row = await sealRow(STORES.groups, group);
    if (live === undefined) { await committed((await store(STORES.groups, "readwrite")).put(row)); return; }
    const tx = (await openDb()).transaction([STORES.groups, STORES.settings], "readwrite");
    tx.objectStore(STORES.groups).put(row);
    const settings = tx.objectStore(STORES.settings);
    settings.delete(groupLightKey(group.id));
    if (live) await committed(settings.put(live, groupLiveKey(group.id)));
    else { settings.delete(GROUP_FRAME_RANGE(group.id)); await committed(settings.delete(groupLiveKey(group.id))); }
  },
  /** Every group's small row, by group id. */
  async getGroupLive(): Promise<Map<string, GroupLive>> {
    const settings = await store(STORES.settings, "readonly");
    const [keys, rows] = await Promise.all([wrap(settings.getAllKeys(GROUP_LIVE_RANGE())), wrap(settings.getAll(GROUP_LIVE_RANGE()))]);
    return new Map(keys.map((key, i) => [String(key).slice(groupLiveKey("").length), rows[i] as GroupLive]));
  },
  async putGroupLive(groupId: string, live: GroupLive): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).put(live, groupLiveKey(groupId)));
  },
  /** Every group's pin, reaction line and (a private group's) deletions for everyone that its record is behind on, by group id. */
  async getGroupLight(): Promise<Map<string, GroupLight>> {
    const settings = await store(STORES.settings, "readonly");
    const [keys, rows] = await Promise.all([wrap(settings.getAllKeys(GROUP_LIGHT_RANGE())), wrap(settings.getAll(GROUP_LIGHT_RANGE()))]);
    return new Map(keys.map((key, i) => [String(key).slice(groupLightKey("").length), rows[i] as GroupLight]));
  },
  async putGroupLight(groupId: string, light: GroupLight): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).put(light, groupLightKey(groupId)));
  },
  /** Every private group's frames of my log in rows of their own (`GroupLive.frames`), by group id. */
  async getGroupFrames(): Promise<Map<string, GroupMessageFrame[]>> {
    const settings = await store(STORES.settings, "readonly");
    const [keys, rows] = await Promise.all([wrap(settings.getAllKeys(GROUP_FRAME_RANGE())), wrap(settings.getAll(GROUP_FRAME_RANGE()))]);
    const out = new Map<string, GroupMessageFrame[]>();
    keys.forEach((key, i) => {
      // `groupFrame:<group>:<e>:<n>`
      const text = String(key), groupId = text.slice(groupFrameKey("", "").length - 1, text.lastIndexOf(":", text.lastIndexOf(":") - 1));
      out.set(groupId, [...out.get(groupId) ?? [], rows[i] as GroupMessageFrame]);
    });
    return out;
  },
  async putGroupFrames(groupId: string, put: readonly GroupMessageFrame[], drop: readonly string[]): Promise<void> {
    if (!put.length && !drop.length) return;
    const settings = await store(STORES.settings, "readwrite");
    let last: IDBRequest | undefined;
    for (const id of drop) last = settings.delete(groupFrameKey(groupId, id));
    for (const f of put) last = settings.put(f, groupFrameKey(groupId, `${f.e}:${f.n}`));
    await committed(last!);
  },
  /** Every community's counter row (`CommunitySeq`), by group id. */
  async getCommunitySeqs(): Promise<Map<string, CommunitySeq>> {
    const settings = await store(STORES.settings, "readonly");
    const [keys, rows] = await Promise.all([wrap(settings.getAllKeys(COMMUNITY_SEQ_RANGE())), wrap(settings.getAll(COMMUNITY_SEQ_RANGE()))]);
    return new Map(keys.map((key, i) => [String(key).slice(communitySeqKey("").length), rows[i] as CommunitySeq]));
  },
  async putCommunitySeq(groupId: string, seq: CommunitySeq): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).put(seq, communitySeqKey(groupId)));
  },
  /** The communities I left whose chain my app still follows, their secrets sealed as a group's record's are. */
  async getGroupsLeft(): Promise<StoredLeftCommunity[]> {
    const rows = await wrap((await store(STORES.settings, "readonly")).getAll(GROUP_LEFT_RANGE())) as StoredLeftCommunity[];
    return Promise.all(rows.map(row => openRow(STORES.groups, row)));
  },
  async putGroupLeft(left: StoredLeftCommunity): Promise<void> {
    const row = await sealRow(STORES.groups, left);
    await committed((await store(STORES.settings, "readwrite")).put(row, groupLeftKey(left.id)));
  },
  async deleteGroupLeft(groupId: string): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).delete(groupLeftKey(groupId)));
  },
  /** The group and its history. */
  async deleteGroup(groupId: string): Promise<void> {
    const tx = (await openDb()).transaction([STORES.groups, STORES.settings], "readwrite");
    tx.objectStore(STORES.groups).delete(groupId);
    tx.objectStore(STORES.settings).delete(groupLightKey(groupId));
    tx.objectStore(STORES.settings).delete(communitySeqKey(groupId));
    tx.objectStore(STORES.settings).delete(GROUP_FRAME_RANGE(groupId));
    await committed(tx.objectStore(STORES.settings).delete(groupLiveKey(groupId)));
    // By key range, as a chat's (`deleteLink`): one request, not one per message of a long group.
    await deleteHistory(`group:${groupId}`);
  },

  async getServices(): Promise<StoredService[]> {
    return wrap((await store(STORES.services, "readonly")).getAll());
  },
  async putService(service: StoredService): Promise<void> {
    await committed((await store(STORES.services, "readwrite")).put(service));
  },
  async deleteService(serviceId: string): Promise<void> {
    await committed((await store(STORES.services, "readwrite")).delete(serviceId));
  },

  async getSettings(): Promise<Partial<Settings>> {
    return (await wrap((await store(STORES.settings, "readonly")).get("settings"))) ?? {};
  },
  async putSettings(settings: Settings): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).put(settings, "settings"));
  },
};

/** Default IndexedDB-backed `StoragePort` implementation for browser and `fake-indexeddb` runtimes. */
export const idbStoragePort: StoragePort = db;
