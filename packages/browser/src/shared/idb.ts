/**
 * The extension's one IndexedDB database. The peer (offscreen document) and
 * the pages share an origin, so both open it: that is also how file contents
 * move between them without squeezing through runtime messages.
 */
let dbName = "ghostly";

/** Before first use: keeps profiles that share a browser storage area apart (Desktop's GHOSTLY_PROFILE). */
export function setDatabaseName(name: string): void {
  dbName = name;
}
/** The peer database this page uses: its profile's (WISP 04). */
export function databaseName(): string {
  return dbName;
}
/** The schema this build reads and writes. A database stored at a higher one is a newer build's: it is never opened. */
export const DB_VERSION = 19;

/**
 * Why the profile's database did not open. `newer`: a newer Ghostly stored it (IndexedDB never opens a database below
 * its stored version). `blocked`: another window still holds it open at an older version. `full`: no storage space.
 * `denied`: the browser gives this page no storage (a private window, storage blocked for the site). `failed`:
 * anything else, a damaged database included (browsers do not tell that one apart).
 */
export type ProfileOpenReason = "newer" | "blocked" | "full" | "denied" | "failed";

/** What the pages are told (a plain object: it crosses the extension's port), and what a bot reads in `details`. */
export interface ProfileOpenFailure {
  reason: ProfileOpenReason;
  /** The schema version this build reads (`DB_VERSION`). */
  supportedVersion: number;
  /** The version the database is stored at, when it could be read (`newer`). */
  storedVersion?: number;
  /** What the browser said, in its own words. */
  detail?: string;
}

/** The profile's database did not open. Nothing was changed, and nothing is ever deleted or reset because of it. */
export class ProfileOpenError extends Error {
  constructor(readonly failure: ProfileOpenFailure) {
    super(profileOpenMessage(failure));
    this.name = "ProfileOpenError";
  }
}

/** The failure in plain English, for logs, the CLI and anything that shows an engine error as it came. */
export function profileOpenMessage(failure: ProfileOpenFailure): string {
  const could = "Ghostly could not open this profile's data";
  switch (failure.reason) {
    case "newer":
      return `This profile was last used by a newer version of Ghostly (its data is version ${failure.storedVersion ?? "above " + failure.supportedVersion}, this version reads up to ${failure.supportedVersion}). Update Ghostly to open it.`;
    case "blocked": return `${could}: another Ghostly window or tab still has it open with an older version. Close it and try again.`;
    case "full": return `${could}: this device is out of storage space. Free some space and try again.`;
    case "denied": return `${could}: storage is not allowed here (a private window, or storage blocked for this site).`;
    default: return `${could}${failure.detail ? `: ${failure.detail}` : ""}`;
  }
}

/** What the start of the engine failed with, as the failure the pages show: a database that did not open, or anything else. */
export function profileOpenFailure(error: unknown): ProfileOpenFailure {
  if (error instanceof ProfileOpenError) return error.failure;
  // The database opened but a first write found no room (Chromium aborts the transaction with an empty message).
  const quota = quotaError(error);
  if (quota) return failureOf(quota);
  const detail = error instanceof Error ? error.message : String(error);
  return { reason: "failed", supportedVersion: DB_VERSION, ...(detail ? { detail } : {}) };
}

/**
 * A failed call as the client hears it (engine/server.ts): the error's message. Only the message travels, so a storage
 * write the browser refused for want of space (Chromium's QuotaExceededError has an empty message) says so, its name
 * kept for the ⓘ.
 */
export function errorLine(error: unknown): string {
  if ((error as { name?: unknown } | null)?.name === "QuotaExceededError") {
    const message = error instanceof Error ? error.message.trim() : "";
    return `Not enough space on this device (QuotaExceededError${message ? `: ${message}` : ""})`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The no-room error's names: the standard one and Firefox's (its legacy code, 22, is read as well). */
const QUOTA_NAMES: ReadonlySet<unknown> = new Set(["QuotaExceededError", "NS_ERROR_DOM_QUOTA_REACHED"]);

/**
 * The no-room error behind `error`, as thrown or wrapped: a transaction's abort (`error`, an event's `target.error`)
 * or an Error's `cause`. Undefined when it is not one.
 */
function quotaError(error: unknown, depth = 0): { name?: unknown; message?: unknown } | undefined {
  if (!error || typeof error !== "object" || depth > 3) return undefined;
  const e = error as { name?: unknown; code?: unknown; error?: unknown; target?: { error?: unknown } | null; cause?: unknown };
  if (QUOTA_NAMES.has(e.name) || (typeof DOMException !== "undefined" && error instanceof DOMException && e.code === 22)) return e;
  return quotaError(e.error, depth + 1) ?? quotaError(e.target?.error, depth + 1) ?? quotaError(e.cause, depth + 1);
}

/**
 * `blockedMs`: how long an open that another window blocks may wait for that window to let go before it is said to be
 * blocked. `silentMs`: how long an open may go without any answer from the browser (no success, error, blocked or
 * upgrade) before it is said to have failed. An upgrade that started has its answer and may take as long as it needs.
 */
export const OPEN_TIMINGS = { blockedMs: 10_000, silentMs: 30_000 };

function failureOf(error: unknown): ProfileOpenFailure {
  const name = (error as { name?: unknown } | null)?.name;
  const message = (error as { message?: unknown } | null)?.message;
  const detail = [typeof name === "string" ? name : "", typeof message === "string" ? message : ""].filter(Boolean).join(": ");
  const reason: ProfileOpenReason = name === "VersionError" ? "newer"
    : quotaError(error) ? "full"
      // Firefox's private windows of old, storage blocked for the site, or no IndexedDB at all.
      : name === "BlockedError" ? "blocked"
      : name === "SecurityError" || name === "InvalidStateError" || name === "ReferenceError" || name === "TypeError" ? "denied"
        : "failed";
  return { reason, supportedVersion: DB_VERSION, ...(detail ? { detail } : {}) };
}

/**
 * The version a database is stored at, read without changing it: an open that names no version opens what is there.
 * Only for a database known to exist (an open without a version would make a missing one).
 */
function storedVersion(name: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(name);
      // It did not exist after all: leave nothing behind.
      request.onupgradeneeded = () => { try { request.transaction?.abort(); } catch { /* already over */ } };
      request.onsuccess = () => { const { version } = request.result; request.result.close(); resolve(version); };
      request.onerror = request.onblocked = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}
/** The messages store's index of card messages (`card.kind`): what `db.getCardMessages` reads. */
export const CARD_INDEX = "byCardKind";
/** The messages store's index of the messages that carry a file, by chat (`linkId`, `file.id`): what `db.getFileMessages` reads. */
export const FILE_INDEX = "byLinkFile";
/**
 * The messages store's index of the rows that hold the frame their group message came in (`StoredMessage.frame`), by
 * group (`linkId`, `frame.t`): what `db.getFramedMessages` reads.
 */
export const FRAME_INDEX = "byLinkFrame";
/** The messages store's index of rows that carry a payment id (`linkId`, `paymentId`): what `db.findByPaymentId` reads. */
export const PAYMENT_INDEX = "byLinkPayment";
/** The messages store's index of rows that carry a wire id (`linkId`, `wireId`): what `db.findByWireId` reads. */
export const WIRE_INDEX = "byLinkWire";
/** The messages store's index of replies by resolved original (`linkId`, `replyTo.messageId`): what `db.findByReplyTo` reads. */
export const REPLY_INDEX = "byLinkReplyTo";
/** The wallet history's index by (mint, time): what `newestWalletTx` reads. */
export const WALLET_TX_INDEX = "byMintTime";

export const STORES = {
  links: "links",
  messages: "messages",
  services: "services",
  settings: "settings",
  files: "files",
  proofs: "proofs",
  payments: "payments",
  quotes: "quotes",
  walletTx: "walletTx",
  melts: "melts",
  /** Swaps at a mint that have not finished (`PendingSwap`): what gets their outputs back when an answer is missed. */
  swaps: "swaps",
  intents: "paymentIntents",
  /** Private groups (WISP 900): membership chain, epoch secrets and my own recent messages, by group id. */
  groups: "groups",
  /** Files kept in 1 MiB pieces where the platform has no file system for them (see `fileBytesIdb.ts`). */
  fileChunks: "fileChunks",
  /**
   * What changes about a stored file after it is stored, by file id. A `files` record is written once and never
   * again: WebKit loses the Blob of a record written back with the Blob it read (see `fileStore`).
   */
  fileState: "fileState",
  /** Installed mini-apps (WISP 1200 § Updates and rollback), by app reference: `InstalledApp` (`engine/apps.ts`). */
  apps: "apps",
  /** The app stores the person added, by store key: `AddedAppStore`. A store is its key; its URL is kept on the record. */
  appStores: "appStores",
  /** Each installed app's own storage, by (app reference, scope, key): `AppStorageRow`. Scope: a chat's link id, or `alone`. */
  appStorage: "appStorage",
  /**
   * The messages that carry an escrow or marketplace block (`carriesEscrowBlock`), by `[linkId, id]`, for
   * `db.getEscrowBlockMessages`: derived from the messages store only, kept in step by its writes in their own
   * transactions and rebuilt from it when its stamp (`ESCROW_BLOCK_STAMP`) is missing or of another index version.
   * Never in a backup: a restored profile builds it again.
   */
  escrowBlocks: "escrowBlocks",
} as const;

/**
 * The stores a backup carries the shape of but not the rows: what is derived from other stores and built again from
 * them (`STORES.escrowBlocks`), so a restore (whose messages may also come from outside this database) never trusts it.
 */
export const DERIVED_STORES: readonly string[] = [STORES.escrowBlocks];
/** The escrow index's stamp, its one record keyed by a string (every other key is an array, which sorts after strings). */
export const ESCROW_BLOCK_STAMP = "index";

/** The app storage store's index by (app reference, scope): one scope's rows, for its 5 MiB cap and its keys. */
export const APP_STORAGE_SCOPE_INDEX = "byAppScope";
/** The app storage store's index by scope: every app's rows of one chat, which go with the chat. */
export const APP_STORAGE_CHAT_INDEX = "byScope";

/**
 * A file's contents. Metadata travels with the chat message; this is only the bytes: in `blob` for a file
 * small enough to hold whole, or in the platform's file storage (`bytes`, see `fileBytes.ts`) under the same id.
 * Ids are `<link id>-out-<random>` for files we send and `<link id>-in-<random>` for
 * files we receive, both chosen here. Files stored before that are `<link id>-<wire id>`
 * without `direction` and are still read under their old id.
 */
export interface StoredFile {
  id: string;
  linkId: string;
  blob?: Blob;
  /** Where the bytes are when there is no `blob`. */
  bytes?: import("./fileBytes").FileBytesKind;
  createdAt: number;
  direction?: "in" | "out";
  /** The id the file had on the data link. */
  wireId?: string;
  digest?: string;
  metadata?: { name: string; size: number; mime: string; timestamp: number; voice?: import("@ghostly/core").VoiceMeta; video?: import("@ghostly/core").VideoMeta; image?: import("@ghostly/core").ImageMeta };
  transfer?: { state: "transferring" | "done" | "failed"; transferred: number; size: number; error?: string };
  /** files/3: the transfer's own record (`@ghostly/core` `FileTransferRecord`), kept so it resumes after a restart. */
  wire3?: import("@ghostly/core").FileTransferRecord;
  /** Its bytes were left out of the light backup this profile was restored from (WISP 05 § Light backups). */
  leftOut?: boolean;
  /**
   * A file the contact said on the DHT floor (WISP 403 § Files), by its wire id: its bubble waits for its offer on the
   * live session, and no byte is here yet. Gone once the offer came (`wireId` and `wire3` then).
   */
  announced?: string;
  /**
   * A file of a group (WISP 503), its `linkId` `group:<id>`: the message that announced it and its author, whether this
   * device fetched it without asking (it counts toward the group's automatic limit), and whether its person asked for it.
   * `digest` is the author's, which the bytes are checked against.
   */
  /**
   * A group's file (WISP 503): its message, author and, when its announcement reached this device said again under a
   * later epoch than the message's own, that epoch (`arrived`). A `ts` on records from before is not read.
   */
  group?: { message: string; author: string; arrived?: number; auto?: boolean; asked?: boolean; paused?: boolean };
}

/** The fields of a stored file that change after it is stored: kept in `STORES.fileState`, read over the record's own. */
type FileStateFields = Partial<Pick<StoredFile, "bytes" | "digest" | "transfer" | "wire3" | "group" | "leftOut">>;
type FileState = { id: string } & FileStateFields;

let dbPromise: Promise<IDBDatabase> | null = null;
let dbFactory: IDBFactory | undefined;

export function openDb(): Promise<IDBDatabase> {
  if (dbFactory !== indexedDB) {
    dbPromise = null;
    dbFactory = indexedDB;
  }
  dbPromise ??= new Promise((resolve, reject) => {
    let settled = false;
    let blocked: ReturnType<typeof setTimeout> | undefined;
    // A browser fault (WebKit had one on a first page load): an open that never answers, which left the app looking
    // alive with an engine that never started. Without an answer in time it is said as a failure, and Try again reloads.
    const silent = setTimeout(() => fail({ name: "TimeoutError", message: `the browser did not answer in ${Math.round(OPEN_TIMINGS.silentMs / 1000)} s` }), OPEN_TIMINGS.silentMs);
    // Said once, as what it is (`ProfileOpenError`): the engine does not start, and the pages show why.
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(blocked);
      clearTimeout(silent);
      const failure = failureOf(error);
      if (failure.reason !== "newer") { reject(new ProfileOpenError(failure)); return; }
      void storedVersion(dbName).then((version) => reject(new ProfileOpenError({ ...failure, ...(version !== undefined ? { storedVersion: version } : {}) })));
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(dbName, DB_VERSION);
    } catch (error) {
      fail(error);
      return;
    }
    request.onupgradeneeded = () => {
      clearTimeout(silent);
      const db = request.result;
      const has = (name: string) => db.objectStoreNames.contains(name);
      if (!has(STORES.links)) db.createObjectStore(STORES.links, { keyPath: "id" });
      if (!has(STORES.services)) db.createObjectStore(STORES.services, { keyPath: "id" });
      if (!has(STORES.settings)) db.createObjectStore(STORES.settings);
      if (!has(STORES.messages)) {
        db.createObjectStore(STORES.messages, { keyPath: ["linkId", "id"] }).createIndex("byLink", "linkId");
      }
      if (!has(STORES.proofs)) db.createObjectStore(STORES.proofs, { keyPath: "secret" });
      if (!has(STORES.payments)) db.createObjectStore(STORES.payments, { keyPath: "id" });
      if (!has(STORES.quotes)) db.createObjectStore(STORES.quotes, { keyPath: "quote" });
      if (!has(STORES.walletTx)) db.createObjectStore(STORES.walletTx, { keyPath: "id" });
      // v5: Lightning payments the mint has not settled yet, and the proofs they hold.
      if (!has(STORES.melts)) db.createObjectStore(STORES.melts, { keyPath: "quote" });
      if (!has(STORES.intents)) db.createObjectStore(STORES.intents, { keyPath: "review.id" });
      if (!has(STORES.files)) {
        db.createObjectStore(STORES.files, { keyPath: "id" }).createIndex("byLink", "linkId");
      }
      // v7: private groups.
      if (!has(STORES.groups)) db.createObjectStore(STORES.groups, { keyPath: "id" });
      // v8: files in pieces, for platforms without the origin-private file system.
      if (!has(STORES.fileChunks)) db.createObjectStore(STORES.fileChunks, { keyPath: ["id", "index"] });
      // v9: what changes about a stored file, apart from its record (see `fileStore`).
      if (!has(STORES.fileState)) db.createObjectStore(STORES.fileState, { keyPath: "id" });
      // v10: a chat's messages in time order, so its latest page is read without the rest.
      const messages = request.transaction!.objectStore(STORES.messages);
      if (!messages.indexNames.contains("byLinkTime")) messages.createIndex("byLinkTime", ["linkId", "timestamp"]);
      // v11: the messages that carry a status card, by the card's kind, across every chat and group (the Tasks board).
      // A message without a card has no such key and is not in it, so the index is as small as the cards are few.
      if (!messages.indexNames.contains(CARD_INDEX)) messages.createIndex(CARD_INDEX, "card.kind");
      // v12: swaps at a mint, written down before the mint is asked.
      if (!has(STORES.swaps)) db.createObjectStore(STORES.swaps, { keyPath: "id" });
      // v13: no change of the schema. A build from here can hold a frozen copy of a profile on a standby device (WISP 06
      // § Compatibility and rollout): the step keeps an older build (1.0.3 reads 12) from opening and starting one.
      // v14: mini-apps (WISP 1200): the installed apps, the stores added and each app's storage per scope. Empty until the
      // apps feature is on; the bundles themselves are in file storage under `app-<digest>`, outside every store here.
      if (!has(STORES.apps)) db.createObjectStore(STORES.apps, { keyPath: "ref" });
      if (!has(STORES.appStores)) db.createObjectStore(STORES.appStores, { keyPath: "key" });
      if (!has(STORES.appStorage)) {
        const storage = db.createObjectStore(STORES.appStorage, { keyPath: ["ref", "scope", "key"] });
        storage.createIndex(APP_STORAGE_SCOPE_INDEX, ["ref", "scope"]);
        storage.createIndex(APP_STORAGE_CHAT_INDEX, "scope");
      }
      // v15: the wallet history by mint and time, so a refresh reads each network's newest movements without the rest.
      const walletTx = request.transaction!.objectStore(STORES.walletTx);
      if (!walletTx.indexNames.contains(WALLET_TX_INDEX)) walletTx.createIndex(WALLET_TX_INDEX, ["mint", "timestamp"]);
      // v16: the messages that carry a file, by chat or group, so a chat's files are read without its texts (`file list`).
      // A message without a file has no such key and is not in it.
      if (!messages.indexNames.contains(FILE_INDEX)) messages.createIndex(FILE_INDEX, ["linkId", "file.id"]);
      // v17: the rows of a group that hold the frame their message came in, so a group's start takes the frames it hands
      // on without reading its whole history. A row without a frame (a 1:1 chat's, or one that gave it up) is not in it.
      if (!messages.indexNames.contains(FRAME_INDEX)) messages.createIndex(FRAME_INDEX, ["linkId", "frame.t"]);
      // v18: secondary indexes on payment id, wire id and resolved reply target, so point lookups never scan a chat's
      // whole history. Rows without those fields are omitted from the corresponding index.
      if (!messages.indexNames.contains(PAYMENT_INDEX)) messages.createIndex(PAYMENT_INDEX, ["linkId", "paymentId"]);
      if (!messages.indexNames.contains(WIRE_INDEX)) messages.createIndex(WIRE_INDEX, ["linkId", "wireId"]);
      if (!messages.indexNames.contains(REPLY_INDEX)) messages.createIndex(REPLY_INDEX, ["linkId", "replyTo.messageId"]);
      // v19: the messages that carry an escrow or marketplace block, so an escrow list without a chat reads those rows
      // and not every history. Made empty and without its stamp: the first read builds it from the messages (`db.ts`).
      if (!has(STORES.escrowBlocks)) db.createObjectStore(STORES.escrowBlocks);
    };
    request.onsuccess = () => {
      // Opened after it was said to be blocked: nobody uses this connection, and it must not block the next open.
      if (settled) { request.result.close(); return; }
      settled = true;
      clearTimeout(blocked);
      clearTimeout(silent);
      // Let the other context upgrade the schema instead of blocking it.
      request.result.onversionchange = () => {
        request.result.close();
        dbPromise = null;
      };
      resolve(request.result);
    };
    // The event's default aborts nothing here, but an unhandled one is logged as an uncaught error in some browsers.
    request.onerror = (event) => { event.preventDefault?.(); fail(request.error); };
    // Another window holds the database at an older version and has not let go (ours do, on `versionchange`). The
    // open stays pending for as long as that lasts: before, the engine waited with it, silently and for good.
    request.onblocked = () => {
      clearTimeout(silent);
      blocked ??= setTimeout(() => fail({ name: "BlockedError", message: "another connection holds an older version open" }), OPEN_TIMINGS.blockedMs);
    };
  });
  return dbPromise;
}

/** The stores "Clear all data" empties: chats and their keys, messages, files, shared services, groups, mini-apps and their data. */
export const PROFILE_STORES = [STORES.links, STORES.messages, STORES.escrowBlocks, STORES.files, STORES.fileState, STORES.fileChunks, STORES.services, STORES.groups, STORES.apps, STORES.appStores, STORES.appStorage] as const;

/**
 * Records of the settings store that belong to the profile, not to a wallet: its DID and its key, its identity proofs
 * with their keys and revocations and when the contacts' were last looked up for one (and which, of a lookup under way), its own Nostr data, the public profiles it read, the built-in mini-apps it removed
 * (`BUILT_IN_APPS_KEY` of `engine/apps.ts`), the digests of the mini-app bundles it may hold (`APP_BUNDLES_KEY`) and the mini-app revocations it verified (`APP_REVOCATIONS_KEY`), its x401 credentials and their keys (`engine/x401.ts`), its contact links
 * (`engine/contactLinks.ts`), the requests it sent through others' (`engine/contactAsks.ts`) and its saved messages
 * (`engine/saved.ts`), the paid invoices a chat is still to be told of (`engine/payments.ts`), the groups whose admin work
 * it turned off (`GROUP_ADMIN_OFF_KEY`), the escrow replay it owes (`ESCROW_REPLAY_OWED_KEY`), its lock password's
 * handoff verifier (`HANDOFF_VERIFIER` of `engine/nodeTypes.ts`) and the mark its goodbye left for the next start
 * (`DEPARTED_KEY`). A list of what goes
 * rather than of what stays, on purpose: every other record of that store is a wallet's (seeds, configuration, pending
 * operations), and a wallet record a newer version adds must never be deleted by mistake.
 */
export const PROFILE_SETTINGS_KEYS = ["profileDid", "identityProofs", "identityRevocations", "identityRevocationsCheckedAt", "identityRevocationsRound", "identityWithdrawnLookups", "nostrSocial", "publicProfiles", "appBuiltIns", "appBundles", "appRevocations", "x401Credentials", "contactLinks", "contactAsks", "savedMessages", "companionSync", "escrowMarketSeed", "escrowApprovals", "escrowProcessedMsgs", "escrowHeldMsgs", "invoicePaidClaims", "groupAdminOff", "escrowReplayOwed", "handoffVerifier", "departedAtStop"] as const;
/**
 * The identity revocation lookup under way, in parts (`engine/identities.ts`): each holds only the proofs read since the
 * part before, so a lookup writes about its own size in all, not the whole list so far once a minute. The profile's too.
 * `identityRevocationsRound` (in `PROFILE_SETTINGS_KEYS`) is the single record earlier versions kept.
 */
export const REVOCATION_ROUND_PART_PREFIX = "identityRevocationsRound:";
export const revocationRoundPartKey = (n: number): string => `${REVOCATION_ROUND_PART_PREFIX}${n}`;
export const REVOCATION_ROUND_PARTS_RANGE = (): IDBKeyRange => IDBKeyRange.bound(REVOCATION_ROUND_PART_PREFIX, `${REVOCATION_ROUND_PART_PREFIX}\uffff`);
/** The mark this app's goodbye leaves in the settings store for its next start (`GhostlyNode.lastRunDeparted`). */
export const DEPARTED_KEY = "departedAtStop";

/** A group's small row in the settings store (`GroupLive`, `engine/groupRows.ts`): the profile's too. */
export const groupLiveKey = (groupId: string): string => `groupLive:${groupId}`;
export const GROUP_LIVE_RANGE = (): IDBKeyRange => IDBKeyRange.bound(groupLiveKey(""), `${groupLiveKey("")}￿`);
/** A group's pin, reaction line and (a private group's) deletions for everyone, while its record is behind on them (`GroupLight`): the profile's too. */
export const groupLightKey = (groupId: string): string => `groupLight:${groupId}`;
export const GROUP_LIGHT_RANGE = (): IDBKeyRange => IDBKeyRange.bound(groupLightKey(""), `${groupLightKey("")}￿`);
/** A frame of my log in a private group (`GroupLive.frames`, `engine/groupRows.ts`), `id` its `e:n`: the profile's too. */
export const groupFrameKey = (groupId: string, id: string): string => `groupFrame:${groupId}:${id}`;
/** Every group's frames' rows, or one group's. */
export const GROUP_FRAME_RANGE = (groupId?: string): IDBKeyRange => {
  const from = groupId === undefined ? groupFrameKey("", "").slice(0, -1) : groupFrameKey(groupId, "");
  return IDBKeyRange.bound(from, `${from}￿`);
};
/** A community's counter, ahead of its record after a fleeting frame (`CommunitySeq`): the profile's too. */
export const communitySeqKey = (groupId: string): string => `communitySeq:${groupId}`;
export const COMMUNITY_SEQ_RANGE = (): IDBKeyRange => IDBKeyRange.bound(communitySeqKey(""), `${communitySeqKey("")}￿`);
/** A community I left whose chain my app still follows (`StoredLeftCommunity`): the profile's too. */
export const groupLeftKey = (groupId: string): string => `groupLeft:${groupId}`;
export const GROUP_LEFT_RANGE = (): IDBKeyRange => IDBKeyRange.bound(groupLeftKey(""), `${groupLeftKey("")}￿`);
/**
 * Companion sync's saved state (`engine/companionPeer.ts`), the profile's too: a small row (identity, roster, cursors)
 * and one row per scope beside it, so a message rewrites its own chat's row and not every chat's. `companionSync` (in
 * `PROFILE_SETTINGS_KEYS`) is the single record earlier versions kept.
 */
export const COMPANION_SYNC_META_KEY = "companionSync:meta";
export const companionSyncScopeKey = (scope: string): string => `companionSync:scope:${scope}`;
export const COMPANION_SYNC_SCOPE_RANGE = (): IDBKeyRange => IDBKeyRange.bound(companionSyncScopeKey(""), `${companionSyncScopeKey("")}￿`);
/** Every row of that state, its small row and the scopes' (not the earlier versions' `companionSync`). */
export const COMPANION_SYNC_RANGE = (): IDBKeyRange => IDBKeyRange.bound("companionSync:", "companionSync:￿");

/**
 * The fields of the peer's `settings` record that are a wallet's, kept by "Clear all data": the mint list, the first-run
 * wallet setup and the backup reminders. Everything else in it is the profile's (name, picture, network settings,
 * storage credentials for held items, the push subscription and who holds it) and goes.
 */
export const WALLET_SETTINGS_FIELDS = ["mints", "mintsInitialized", "walletSetup", "backupReminders"] as const;
/**
 * The sealed master seed backing Taproot escrow contract and fallback payout keys (`engine/escrowOps.ts`). Kept by
 * "Clear all data" only when active/funded, un-swept settled or cancelled-with-a-live-address escrows remain so spendable escrow keys are never lost,
 * wiped otherwise alongside profile state, and carried intact by profile backups (`backup/database.ts`, `lib/profileBackup.ts`).
 */
export const ESCROW_MASTER_SEED_KEY = "escrowMasterSeed";
/** The sealed seed for public `pls-market/1` listing signatures (`engine/escrowOps.ts`), rotated on "Clear all data". */
export const ESCROW_MARKET_SEED_KEY = "escrowMarketSeed";

const SPENDABLE_ESCROW_STATES: ReadonlySet<string> = new Set([
  "joined",
  "funded_mempool",
  "funded_confirmed",
  "settling",
  "disputed",
]);

/**
 * Whether an escrow record may still hold coins this profile's escrow keys spend: what "Clear all data" keeps, and what
 * Delete profile names as going with the profile.
 */
export function isSpendableEscrowRecord(rec: unknown): rec is Record<string, unknown> {
  if (!rec || typeof rec !== "object") return false;
  const machine = (rec as { machine?: unknown }).machine;
  if (!machine || typeof machine !== "object") return false;
  const state = (machine as { state?: unknown }).state;
  if (typeof state !== "string") return false;
  if (SPENDABLE_ESCROW_STATES.has(state)) return true;
  // A cancel after `joined` leaves the 2-of-3 address live: core lifts it back to funded if coins arrive there.
  if (state === "cancelled") {
    const address = (machine as { recomputedAddress?: unknown }).recomputedAddress;
    return typeof address === "string" && address.length > 0;
  }
  if (state === "settled") {
    if ((rec as { payoutSweptTxid?: unknown }).payoutSweptTxid) return false;
    const flag = (rec as { usesFallbackPayout?: unknown }).usesFallbackPayout;
    if (flag === false) return false;
    if (flag === true) return true;
    // Fail safe for 1.16.0 records upgraded before EscrowOps computed `usesFallbackPayout`.
    const roles = (machine as { roles?: Record<string, { payoutAddress?: unknown }> }).roles;
    return Boolean(
      (typeof roles?.buyer?.payoutAddress === "string" && roles.buyer.payoutAddress) ||
        (typeof roles?.seller?.payoutAddress === "string" && roles.seller.payoutAddress),
    );
  }
  return false;
}

/**
 * What a kept escrow holds once the profile is cleared: what a spend needs (keys, addresses, outpoints, proposals) and
 * what its counterparts' frames are checked against (their peer keys, bound by their role signatures, and its chat).
 * Its title, the contacts' names, the card it was shown in and every reason written in it (dispute, its evidence's
 * file names, cancel) go: words a spend never reads. A list of what goes: a free-text field a newer record adds
 * belongs here too.
 */
function scrubRetainedEscrowRecord(rec: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(rec);
  delete cloned.cardMessageId;
  const machine = cloned.machine as Record<string, unknown> | undefined;
  if (machine && typeof machine === "object") {
    if (typeof machine.title === "string") machine.title = "";
    delete machine.cancelReason;
    const approvals = machine.cancelApprovals as Record<string, Record<string, unknown>> | undefined;
    if (approvals && typeof approvals === "object") {
      for (const approval of Object.values(approvals)) if (approval && typeof approval === "object") delete approval.reason;
    }
    const dispute = machine.dispute as Record<string, unknown> | undefined;
    if (dispute && typeof dispute === "object") {
      dispute.reason = "";
      if (Array.isArray(dispute.evidence)) {
        for (const item of dispute.evidence) if (item && typeof item === "object") (item as Record<string, unknown>).name = "";
      }
    }
    const roles = machine.roles as Record<string, Record<string, unknown>> | undefined;
    if (roles && typeof roles === "object") {
      for (const slot of Object.values(roles)) {
        if (slot && typeof slot === "object") {
          delete slot.label;
        }
      }
    }
  }
  return cloned;
}

/**
 * "Clear all data" (WISP 04): everything of the profile in its peer database except its wallets. The chats' stores are
 * emptied, the profile's records of the settings store are deleted and the `settings` record keeps only its wallet
 * fields. The wallets (proofs, payments, quotes, history, payment journal, wallet records) stay: ecash is money, and
 * nothing else holds a copy of it. The caller stops the peer first, or it may write back what was just deleted.
 * `database`: another peer database of the profile than the one this page runs on (a fork a handoff kept), opened as
 * stored and closed after; the caller checks it is there, since opening it by name would make it.
 */
let messageSpaceDropper: ((space: string) => Promise<void>) | null = null;

/** Registers how external per-profile message storage (Desktop SQLite) is removed on profile wipe or deletion. */
export function registerMessageSpaceDropper(dropper: ((space: string) => Promise<void>) | null): void {
  messageSpaceDropper = dropper;
}

/** Removes any external message store for `space` (`ghostly` or `ghostly_<ns>`). */
export async function dropMessageSpace(space: string): Promise<void> {
  if (messageSpaceDropper) await messageSpaceDropper(space);
}

export async function clearProfileStores(database?: string): Promise<void> {
  await dropMessageSpace(database ?? dbName).catch(() => {});
  if (typeof indexedDB === "undefined") return;
  const db = database ? await wrap(indexedDB.open(database)) : await openDb();
  try { await clearStoresOf(db); } finally { if (database) db.close(); }
}

async function clearStoresOf(db: IDBDatabase): Promise<void> {
  const names = [...PROFILE_STORES, STORES.settings].filter((name) => db.objectStoreNames.contains(name));
  if (!names.length) return;
  const tx = db.transaction(names, "readwrite");
  for (const name of names) if (name !== STORES.settings) tx.objectStore(name).clear();
  if (names.includes(STORES.settings)) {
    const settings = tx.objectStore(STORES.settings);
    for (const key of PROFILE_SETTINGS_KEYS) settings.delete(key);
    settings.delete(GROUP_LIVE_RANGE());
    settings.delete(GROUP_LIGHT_RANGE());
    settings.delete(GROUP_FRAME_RANGE());
    settings.delete(COMMUNITY_SEQ_RANGE());
    settings.delete(GROUP_LEFT_RANGE());
    settings.delete(COMPANION_SYNC_RANGE());
    settings.delete(REVOCATION_ROUND_PARTS_RANGE());
    const read = settings.get("settings");
    read.onsuccess = () => {
      const record = read.result as Record<string, unknown> | undefined;
      if (!record || typeof record !== "object") return;
      const kept = Object.fromEntries(WALLET_SETTINGS_FIELDS.filter((field) => field in record).map((field) => [field, record[field]]));
      settings.put(kept, "settings");
    };
    const escrowRead = settings.get("escrowRecords");
    escrowRead.onsuccess = () => {
      const raw = escrowRead.result;
      const keptEscrows = Array.isArray(raw)
        ? raw.filter(isSpendableEscrowRecord).map(scrubRetainedEscrowRecord)
        : [];
      if (keptEscrows.length > 0) {
        settings.put(keptEscrows, "escrowRecords");
        const keptIds = new Set(
          keptEscrows
            .map((r) => (typeof r.id === "string" ? r.id : ""))
            .filter(Boolean),
        );
        const usedRead = settings.get("escrowUsedAddresses");
        usedRead.onsuccess = () => {
          const usedRaw = usedRead.result as Record<string, unknown> | undefined;
          if (!usedRaw || typeof usedRaw !== "object") return;
          const prunedUsed = Object.fromEntries(
            Object.entries(usedRaw).filter(
              ([, cid]) => typeof cid === "string" && keptIds.has(cid),
            ),
          );
          if (Object.keys(prunedUsed).length > 0) {
            settings.put(prunedUsed, "escrowUsedAddresses");
          } else {
            settings.delete("escrowUsedAddresses");
          }
        };
      } else {
        settings.delete("escrowRecords");
        settings.delete("escrowUsedAddresses");
        settings.delete(ESCROW_MASTER_SEED_KEY);
      }
    };
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

/** Deletes a database of the origin by name (an SDK's own), as far as the browser lets it: blocked or failed, it gives up quietly. */
export function deleteDatabase(name: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try { const request = indexedDB.deleteDatabase(name); request.onsuccess = request.onerror = request.onblocked = () => resolve(); } catch { resolve(); }
  });
}

/** A read. A write goes through `committed`: its request's success does not mean the browser kept it. */
export function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** What a write the device had no room for says (Chromium's own QuotaExceededError has no message). */
export const NO_ROOM_TO_SAVE = "This device has no room left to save this";

/**
 * A write, settled when its transaction is: kept once it commits, refused when it aborts. On a device out of storage
 * Chromium fires the request's success and then aborts the transaction with QuotaExceededError, so a write awaited on
 * its request alone reads as saved and is gone. The last request of its transaction: the transaction ends before this
 * settles. Several in one transaction settle together.
 */
export function committed<T>(request: IDBRequest<T>): Promise<T> {
  const tx = request.transaction!;
  return new Promise((resolve, reject) => {
    tx.addEventListener("complete", () => resolve(request.result));
    tx.addEventListener("abort", () => {
      const error = tx.error ?? request.error;
      reject(error?.name === "QuotaExceededError" ? Object.assign(new Error(NO_ROOM_TO_SAVE), { name: "QuotaExceededError", cause: error })
        : error ?? new Error("The write was not saved"));
    });
  });
}

export async function store(name: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return (await openDb()).transaction(name, mode).objectStore(name);
}

/**
 * Several writes across stores in one transaction: they all land, or none does.
 * `work` only queues requests; the promise settles when the transaction does.
 */
export async function transact(names: string[], work: (stores: Record<string, IDBObjectStore>) => void): Promise<void> {
  const tx = (await openDb()).transaction(names, "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The wallet could not save"));
    tx.onerror = () => reject(tx.error ?? new Error("The wallet could not save"));
  });
  try {
    work(Object.fromEntries(names.map((name) => [name, tx.objectStore(name)])));
  } catch (error) {
    tx.abort();
    await done.catch(() => {});
    throw error;
  }
  return done;
}

/**
 * The `count` newest wallet movements of the mints `wanted` picks, newest first. Read backwards on the history index, a
 * mint at a time: a mint not wanted, or one whose `count` newest are read, is stepped over at once. What it reads grows
 * with the number of mints, never with the history's length.
 */
export async function newestWalletTx<T extends { timestamp: number }>(wanted: (mint: string) => boolean, count: number): Promise<T[]> {
  const index = (await store(STORES.walletTx, "readonly")).index(WALLET_TX_INDEX);
  const rows: T[] = [];
  await new Promise<void>((resolve, reject) => {
    let mint: string | undefined, taken = 0;
    const read = (below: IDBKeyRange | null) => {
      const request = index.openCursor(below, "prev");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(); return; }
        const [at] = cursor.key as [string, number];
        if (at !== mint) { mint = at; taken = 0; }
        // A new cursor below every key of this mint starts at the next mint's newest movement. Not `continue(key)`:
        // fake-indexeddb (the CLI's and Desktop-headless' IndexedDB) walks every key that skips.
        if (taken >= count || !wanted(at)) { read(IDBKeyRange.upperBound([at, -Infinity], true)); return; }
        rows.push(cursor.value as T);
        taken++;
        cursor.continue();
      };
    };
    read(null);
  });
  return rows.sort((a, b) => b.timestamp - a.timestamp).slice(0, count);
}

/** A stored file as it stands: its record, with what changed since it was stored read over it. */
function withState(file: StoredFile, state: FileState | undefined): StoredFile {
  if (!state) return file;
  const { id: _id, ...fields } = state;
  return { ...file, ...fields };
}

/**
 * The files store. A record is written once, by `put`, and never written back: what changes later (`patch`,
 * `updateTransfer`) goes to `STORES.fileState` and is read over it. WebKit (Safari, the macOS app) keeps a stored
 * Blob as a file the record points to, and a record written back with the Blob it read can lose that file: from
 * then on every read of it fails with "The object can not be found here." For the same reason a Blob read from
 * here is never put here again, under any id (a forward copies the bytes into a Blob of its own).
 */
export const fileStore = {
  /** Stores a file anew: whatever changed about an earlier file under this id is forgotten. */
  async put(file: StoredFile): Promise<void> {
    await transact([STORES.files, STORES.fileState], stores => {
      stores[STORES.files].put(file);
      stores[STORES.fileState].delete(file.id);
    });
  },
  async updateTransfer(id: string, transfer: NonNullable<StoredFile["transfer"]>): Promise<void> {
    await fileStore.patch(id, { transfer });
  },
  /** Changes some fields of a stored file (never its record, see above); nothing happens to one that was deleted. */
  async patch(id: string, fields: FileStateFields): Promise<void> {
    await transact([STORES.files, STORES.fileState], stores => {
      const exists = stores[STORES.files].getKey(id);
      exists.onsuccess = () => {
        if (exists.result === undefined) return;
        const state = stores[STORES.fileState].get(id);
        state.onsuccess = () => { stores[STORES.fileState].put({ ...(state.result as FileState | undefined), ...fields, id } satisfies FileState); };
      };
    });
  },
  async get(id: string): Promise<StoredFile | undefined> {
    const tx = (await openDb()).transaction([STORES.files, STORES.fileState], "readonly");
    const [file, state] = await Promise.all([
      wrap<StoredFile | undefined>(tx.objectStore(STORES.files).get(id)),
      wrap<FileState | undefined>(tx.objectStore(STORES.fileState).get(id)),
    ]);
    return file && withState(file, state);
  },
  /**
   * A link's files in two requests: what changed about them is read as one range, from the least of their ids to the
   * greatest. A link's file ids share its prefix (`<link>-in-`, `group-<id>-out-`…), so the range holds little else, and
   * whatever else it holds is not theirs. A read per file was 16,000 requests at every start with 200 files per chat
   * and 300 per group (50 chats, 20 groups).
   *
   * Only the ids come off the `byLink` index; the records are read from the store itself, over the same range. WebKit
   * (the macOS app) hands back a record read through an index with its Blob missing its stored bytes, and for a File
   * dropped or pasted in it then reaches for the path the File came from: the network process refuses that and ends
   * the page, at every start.
   */
  async listForLink(linkId: string): Promise<StoredFile[]> {
    const tx = (await openDb()).transaction([STORES.files, STORES.fileState], "readonly");
    const store = tx.objectStore(STORES.files);
    // Strings sort by UTF-16 code unit, as IndexedDB orders its keys.
    const ids = (await wrap(store.index("byLink").getAllKeys(linkId)) as string[]).sort();
    if (!ids.length) return [];
    const range = IDBKeyRange.bound(ids[0], ids[ids.length - 1]);
    const files = (await wrap<StoredFile[]>(store.getAll(range))).filter(file => file.linkId === linkId);
    const states = new Map((await wrap<FileState[]>(tx.objectStore(STORES.fileState).getAll(range))).map(state => [state.id, state]));
    return files.map(file => withState(file, states.get(file.id)));
  },
  /** The id of every group a stored file is of (`linkId` `group:<id>`), read off the index: no record is loaded. */
  async groupIds(): Promise<string[]> {
    const index = (await store(STORES.files, "readonly")).index("byLink"), ids: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const request = index.openKeyCursor(IDBKeyRange.bound("group:", "group:\uffff"), "nextunique");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve();
        ids.push(String(cursor.key).slice("group:".length));
        cursor.continue();
      };
    });
    return ids;
  },
  /** The id of every stored file whose bytes are a Blob in its record. */
  async blobIds(): Promise<string[]> {
    const files = await store(STORES.files, "readonly"), ids: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const request = files.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve();
        if ((cursor.value as StoredFile).blob) ids.push(String(cursor.key));
        cursor.continue();
      };
    });
    return ids;
  },
  /**
   * A file whose Blob was copied to file storage (`kind`, under its id): its record without the Blob from now on. Written
   * back without the Blob it read, so not what WebKit loses (see above); what changed about it since (`fileState`) stays.
   * False when the record is gone or holds no Blob any more: the copy is the caller's to remove.
   */
  async movedToBytes(id: string, kind: NonNullable<StoredFile["bytes"]>): Promise<boolean> {
    let moved = false;
    await transact([STORES.files], stores => {
      const read = stores[STORES.files].get(id);
      read.onsuccess = () => {
        const record = read.result as StoredFile | undefined;
        if (!record?.blob) return;
        const { blob: _blob, ...rest } = record;
        stores[STORES.files].put({ ...rest, bytes: kind } satisfies StoredFile);
        moved = true;
      };
    });
    return moved;
  },
  async delete(id: string): Promise<void> {
    await transact([STORES.files, STORES.fileState], stores => {
      stores[STORES.files].delete(id);
      stores[STORES.fileState].delete(id);
    });
  },
  async deleteForLink(linkId: string): Promise<void> {
    const tx = (await openDb()).transaction([STORES.files, STORES.fileState], "readwrite");
    const files = tx.objectStore(STORES.files), state = tx.objectStore(STORES.fileState);
    const keys = await wrap(files.index("byLink").getAllKeys(linkId));
    await Promise.all(keys.flatMap((key) => [committed(files.delete(key)), committed(state.delete(key))]));
  },
};
