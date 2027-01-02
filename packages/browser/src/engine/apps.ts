import {
  APP_BUNDLE_LIMITS, APP_BUNDLE_MAGIC, APP_ICON_PATH, APP_STATEMENT_LIMITS, APP_STORE_LIMITS, appDigest, appViewOf, appFingerprint, appRef, appRefPublisher, appRevocationFor, appRevocationId, appRevocationsNaming, appsListed, appStoreDecision,
  addedAppPermissions, appUpdateDecision, canonicalJson, canonicalJsonBytes, checkAppBeforeRun, isAppHash, isAppKey, isAppRef, planAppUpdate, readAppBundleAsync, readAppRevocation, readAppRevocationShape,
  appRevocationsFileEntries,
  pacer, readAppStoreSteps, readCanonicalJson, sha256Paced, toBase64Url, utf8Decode, utf8Encode, verifyAppRevocation,
  type AppBundle, type AppListing, type AppManifest, type AppPermission, type AppRemoval, type AppRevocationsChecked, type AppStoreIndex, type AppStoreKind,
  type AppStoreRead,
  type AppStoreView, type AppViewMode, type AppVersion, type JsonValue, type SignedAppRevocation,
} from "@ghostly/core";
import { APP_STORAGE_SCOPE_INDEX, STORES, openDb, store, wrap, committed } from "../shared/idb";
import { FILE_BYTES_STEP, fileBytes, fileBytesOf, fileSpace, type FileBytes, type FileBytesKind } from "../shared/fileBytes";
import { bundleLength } from "../shared/appBundleLength";
import { APP_FETCH_LIMITS, AppFetchError, appPasteUrl, besideUrl, isAppFetchUrl, isGitHubPage, type AppFetcher } from "./appFetch";
import { BUILT_IN_APPS, DEFAULT_APP_STORES, type BuiltInApp } from "./appDefaults";

/*
 * The engine's app store (WISP 1200 § Updates and rollback, § Stores, § Permissions): the mini-apps installed in this
 * profile, the stores the person added, and each app's own storage per chat.
 *
 * - A bundle is kept whole, by digest, in file storage (`app-<digest>`), the same storage as chat files, but with no
 *   `files` row: a backup carries the installed list, the stores and the storage, never the bundles, and a restored
 *   profile shows "Needs its files" until a source answers again. A device move hands the bundles its records name over
 *   by digest beside the chat files (`handoffProfile.ts` in the app).
 * - The installed list (reference, publisher, the `sequence` and digest installed, the permissions granted, the
 *   manifest), the stores (URL and pinned key, with the last index read) and the storage rows are in the profile's
 *   database (`STORES.apps`, `STORES.appStores`, `STORES.appStorage`).
 * - Nothing is read from the network until the person asks (a store added or opened, an app fetched) or an app is
 *   installed; then at start and every 24 hours. Reads go only to the hosts of `appFetch.ts`.
 * - Nothing installs before the person saw the checked bundle: `preview` fetches, checks and keeps it in memory,
 *   `install` stores it. An update that adds permissions waits for the person (`acceptUpdate`); a lower `sequence` is
 *   never installed; the same `sequence` with another digest is refused and marked.
 * - An app that comes with Ghostly (`BUILT_IN_APPS`, WISP 1200 § Built-in apps) is offered, not installed: no record, no
 *   file and no permission until the person opens it and allows what it asks. Once the person removes it, a mark in the
 *   settings store (`BUILT_IN_APPS_KEY`) keeps it from being offered again; installing it clears the mark.
 */

/** The scope of an app opened alone, outside every chat. Other scopes are the link ids of 1:1 chats. */
export const APP_SCOPE_ALONE = "alone";

export const APP_STORAGE_LIMITS = {
  /** A key, in UTF-8 bytes. */
  keyBytes: 256,
  /** A value, as compact JSON in UTF-8 bytes. */
  valueBytes: 64 * 1024,
  /**
   * Counted for each key beside its own bytes and its value's: what the row costs on the device (the app's reference and
   * the scope, in the row's own key and in its two indexes). Without it a scope of one-byte values held 20 times its 5 MiB.
   */
  rowBytes: 128,
  /**
   * How many times a key's bytes count. The device keeps a key four times (the row's own key, its value and both
   * indexes), three of them as UTF-16, about 10 bytes for each byte of the key: counted once, a scope of 256-byte keys
   * took 40 to 55 MB for its 5 MiB.
   */
  keyTimes: 8,
  /** Every key and value of one app in one scope, with `rowBytes` for each key and its bytes `keyTimes` over. */
  scopeBytes: 5 * 1024 * 1024,
} as const;

export const APP_CHECK_TIMINGS = {
  /** After the engine starts, so the chats come up first. */
  afterStartMs: 60_000,
  everyMs: 24 * 60 * 60 * 1000,
  /** A check the network was off for, or whose read of the installed apps failed, is tried again this soon, not a day later. */
  offlineRetryMs: 10 * 60 * 1000,
  /**
   * A check that ran while no publisher's file could be reached (the device without a network though Ghostly's is on,
   * the host down or rate-limiting) is tried again after `offlineRetryMs`, then twice as long each time it fails again,
   * up to this.
   */
  unreachedRetryMaxMs: 2 * 60 * 60 * 1000,
  /** A check at start is skipped when every app was checked this recently (a page reloaded several times). */
  freshMs: 60 * 60 * 1000,
} as const;
/** Apps the update check reads at once (their publishers' files, their sources' peeks): all on the same two hosts. */
const APP_CHECK_PARALLEL = 6;
/**
 * Stores a refresh reads at once: each read is two requests (its index and `.sig`), and a store behind the copy the
 * person took reads that copy beside them, so about as many requests as the update check's apps.
 */
const STORE_READ_PARALLEL = 4;

/** Revocations are checked this long at a time before the page's thread is let go. */
const REVOCATIONS_SLICE_MS = 10;
/**
 * `ghostly-revoke.json` files whose result for one app is kept, so an unchanged one is not read again (the oldest dropped
 * first): at most this many, or the ones the last update check read, and of the lists held at most one file's limit of
 * bytes in all. A publisher's file is small; nine large ones beside one app's URLs, or one that changes at every check,
 * would stay for the engine's life.
 */
const REVOCATION_FILES_KEPT = { max: 64, bytes: APP_FETCH_LIMITS.revocationsBytes } as const;
/**
 * Verdicts of `ghostly-revoke.json` files (every entry verified, or the file refused), by the SHA-256 of their bytes:
 * a file whose list was dropped from `REVOCATION_FILES_KEPT` is read again with no signature checked. About 64 bytes
 * each; the oldest dropped first.
 */
const REVOCATION_VERDICTS_KEPT = 1024;
/**
 * Revocations of store indexes and `ghostly-revoke.json` files whose signature was checked, kept by `appRevocationId` so
 * an index or file that changes around them, or the same entries in another order at another place, does not have each
 * checked again (the one read longest ago dropped first): four indexes' and four full files' worth, about 2 MiB.
 */
const STORE_REVOCATIONS_KEPT = 4 * APP_STORE_LIMITS.revoked + 4 * APP_STATEMENT_LIMITS.revocations;
/** A fetched bundle kept for its install screen: at most this many, for this long. */
const STAGED = { max: 4, ms: 10 * 60 * 1000 } as const;
/**
 * Checked bundles kept in memory: the most recently used `min`, and beyond them each one a running app used (`entry`,
 * `file`, `fileAt`) within `ms`. The engine is not told when an app closes; one not used for that long goes, and is read
 * and checked again if it still runs.
 */
const BUNDLES_KEPT = { min: 2, ms: 60 * 1000 } as const;
/** URLs the engine remembers it read whole and refused (`Apps.refusedReads`). */
const REFUSED_READS_KEPT = 256;
/** The first bytes of a bundle: magic, the manifest's length and the largest manifest. */
const PEEK_BYTES = APP_BUNDLE_MAGIC.length + 4 + APP_BUNDLE_LIMITS.manifestBytes;
/** What a peek reads first: the magic, the length and any usual manifest (about 1 KiB). A longer one is read to its end after. */
const PEEK_FIRST_BYTES = 4 * 1024;

const bundleId = (digest: string) => `app-${digest}`;


/** A bundle's file as written: where it is kept, and its whole file's SHA-256 (`InstalledApp.sha256`). */
type BundleFile = { bytes: FileBytesKind; sha256: string };

/** One installed app, by reference (`STORES.apps`). */
export interface InstalledApp {
  ref: string;
  publisher: string;
  name: string;
  /** The version installed: the highest `sequence` installed, and its digest. */
  sequence: number;
  digest: string;
  /** What the person granted. */
  permissions: AppPermission[];
  manifest: AppManifest;
  /** Where the bundle's bytes are kept. */
  bytes: FileBytesKind;
  /**
   * The SHA-256 of the bundle's whole file (base64url), as written: a device move hands the file over by it without
   * reading it all again. Absent on a record from before it was kept, or whose file another write may have replaced.
   */
  sha256?: string;
  /** The URL the installed version was read from. */
  from: string;
  /**
   * The `ghostly-revoke.json` beside where its earlier versions came from and the sources they named, the first
   * `FORMER_SOURCES_KEPT` met (`formerSourcesOf`): its publisher's revocations are read there too, so a version that
   * names only other URLs does not move them away from where the publisher still can publish. Absent on a record from
   * before they were kept, or of an app that never changed version.
   */
  formerSources?: string[];
  /**
   * The key of the store the person installed it from (WISP 1200 § Updates and rollback): it then updates only to the
   * version that store's signed index lists, never to a newer one found at its publisher's sources first. Absent for an
   * app added by URL or from a card, which takes a valid newer version from its sources or any of the person's stores.
   */
  store?: string;
  installedAt: number;
  updatedAt: number;
  /** Revocations signed by its publisher, read beside its sources and kept (a store's are read from the store). */
  revocations?: SignedAppRevocation[];
  /** Another bundle with an installed or waiting `sequence` and another digest: refused, the one held kept. */
  equivocation?: { sequence: number; digest: string; at: number };
  /** A newer version that adds permissions: kept until the person accepts them. */
  pending?: { sequence: number; digest: string; manifest: AppManifest; added: AppPermission[]; bytes: FileBytesKind; sha256?: string; from: string; at: number };
  checkedAt?: number;
}

/** A store the person added, by its key (`STORES.appStores`). A store is its key: another key at the URL is another store. */
export interface AddedAppStore {
  key: string;
  url: string;
  /**
   * The URL of a newer copy of its index the person took (Update store) while `url` was behind: read too while `url` does
   * not hold the index held (a commit-pinned `url` never will), dropped once it does.
   */
  copyUrl?: string;
  addedAt: number;
  /** A default store of this build. */
  preloaded?: true;
  /** A store the person removed: kept, without its index, so a default one does not come back. */
  removed?: true;
  /** A removed store's last index taken (its `sequence` and digest): adding the store back refuses an older one. */
  seen?: { sequence: number; digest: string };
  index?: AppStoreIndex;
  /** SHA-256 of the index's bytes. */
  digest?: string;
  fetchedAt?: number;
  equivocation?: { sequence: number; digest: string; at: number };
  /** What went wrong at the last read: a refusal code, or the fetch error's. */
  problem?: string;
  /** The HTTP status the host answered when `problem` is `status`: its own trouble (5xx, 429) passes, a 404 does not. */
  problemStatus?: number;
}

/** Where a bundle's file lies in the client's own file storage (`Apps.fileAt`): bytes `offset` to `offset + length` of `id`. */
export interface AppFileAt { space: string; id: string; offset: number; length: number; sha256: string }

/** One key of one app's storage in one scope (`STORES.appStorage`): the value as JSON, and the bytes of the key and the value. */
export interface AppStorageRow { ref: string; scope: string; key: string; value: string; size: number }
/**
 * What one scope holds, as raw sums: its rows, their keys' bytes and their `size` (key and value). Kept in the scope's
 * counter row beside the rows, written in the same transaction as each of them, so a write after a start reads no
 * value to count the scope. Sums, not the count itself: a change of how bytes count (`costOf`) counts them anew.
 */
export interface AppScopeCount { rows: number; keyBytes: number; size: number }
/**
 * The key of a scope's counter row (`AppScopeCount` as JSON in `value`, `size` 0): an app's key is never empty
 * (`keyOf`), and the app's own rows of a scope are `keysOf`, which leaves it out.
 */
const COUNT_KEY = "";
const NO_ROWS: AppScopeCount = { rows: 0, keyBytes: 0, size: 0 };
/**
 * What rows take of their scope's 5 MiB: `rowBytes` each, their keys `keyTimes` over and their values. Not kept, so a
 * count from before counts alike.
 */
const costOf = ({ rows, keyBytes, size }: AppScopeCount): number =>
  rows * APP_STORAGE_LIMITS.rowBytes + size + (APP_STORAGE_LIMITS.keyTimes - 1) * keyBytes;
/** One row as a count, `sign` -1 to take it away. */
const countOf = ({ key, size }: { key: string; size: number }, sign = 1): AppScopeCount => ({ rows: sign, keyBytes: sign * byteLength(key), size: sign * size });
const plus = (a: AppScopeCount, b: AppScopeCount): AppScopeCount => ({ rows: a.rows + b.rows, keyBytes: a.keyBytes + b.keyBytes, size: a.size + b.size });
function readCount(value: unknown): AppScopeCount | null {
  try {
    const c = JSON.parse(value as string) as Partial<AppScopeCount>;
    return [c.rows, c.keyBytes, c.size].every((n) => Number.isSafeInteger(n) && (n as number) >= 0) ? (c as AppScopeCount) : null;
  } catch { return null; }
}

/** Whether an installed app may run now: `needs-files` when its bundle is not on this device (a restored profile). */
export type AppRunStatus =
  | { status: "ok" }
  | { status: "revoked"; reason?: string }
  | { status: "removed"; by: { store: string; name: string; reason: string; at: number }[] }
  | { status: "needs-files" };

/** Stores that list an app, and whether one of them is curated (only a curated store clears "Unknown publisher"). */
export interface AppListedBy { key: string; name: string; kind: AppStoreKind }

export interface InstalledAppView {
  ref: string;
  name: string;
  publisher: string;
  fingerprint: string;
  title: string;
  tagline: string;
  description?: string;
  version: string;
  sequence: number;
  digest: string;
  permissions: AppPermission[];
  /** Where it shows: in a 1:1 chat only, or full screen (`chat` when its manifest names none). */
  view: AppViewMode;
  /** The URL the installed version was read from: what an app card sent in a chat names (WISP 405 § An app). */
  from: string;
  /** The bundle has an `icon.png` (read with `appFile`, no request). */
  icon: boolean;
  installedAt: number;
  updatedAt: number;
  run: AppRunStatus;
  listedBy: AppListedBy[];
  /** No curated store of the person's lists it (phase 1 has no publisher proofs). */
  unknownPublisher: boolean;
  /** The installed version is the one this client's own list pins (a built-in app): the client vouches for it itself. */
  builtIn?: true;
  pending?: { sequence: number; version: string; added: AppPermission[] };
  equivocation?: { sequence: number; at: number };
  checkedAt?: number;
  /**
   * Versions started here that are no longer the one installed (an update came while they ran) and are now revoked, or
   * removed by a store: `run` judges the installed version only, and a frame that still runs one of these is stopped too.
   */
  stopped?: { digest: string; run: AppRunStatus }[];
  /**
   * Install's and an update's Update's answer only: the permissions this call granted that the app's record did not
   * hold. None when it granted nothing new: the same version installed, or the update accepted, in another tab first.
   */
  granted?: AppPermission[];
}

export interface AppStoreSummary {
  key: string;
  fingerprint: string;
  url: string;
  preloaded: boolean;
  name?: string;
  description?: string;
  kind?: AppStoreKind;
  sequence?: number;
  expires?: number;
  /** Past `expires`: it still installs, and the Apps page says when it was last updated. */
  expired: boolean;
  fetchedAt?: number;
  apps: AppListing[];
  removed: AppRemoval[];
  /** The versions its index revokes (absent: none): the Apps page leaves them out of its listing, as the website's store page does. */
  revoked?: SignedAppRevocation[];
  /**
   * `appStoreList`'s answer only: names `apps`, `removed` and `revoked` as this engine holds them, until they change
   * (absent: no index). Another engine never names other lists so: the name is drawn at random.
   */
  lists?: string;
  /** `appStoreList`'s answer only: these lists are the ones the page named it (`held`), and are left out (`apps`, `removed` empty). */
  listsHeld?: true;
  equivocation?: { sequence: number; at: number };
  problem?: string;
  problemStatus?: number;
}

/**
 * What `previewStore` read, before the person adds it. `held`: the person has this store already (by its key, not
 * removed), with the `sequence` of the index held (absent when none was read yet), and `equivocation` when this index
 * is another one signed under that sequence (the preview marks the held store with it). Add then takes only a newer index.
 */
export interface AppStorePreview { url: string; key: string; fingerprint: string; name: string; description?: string; kind: AppStoreKind; sequence: number; expires: number; expired: boolean; apps: number; held?: { sequence?: number; equivocation?: true };
  /** A store the person removed, whose index here is older than the last one taken from it, or another under its sequence: `addStore` refuses it so. */
  refused?: "rollback" | "equivocation" }

/** Where to fetch an app from: a pasted URL, a store's listing, or a chat card's pointer. */
export type AppSource =
  | { url: string }
  | { store: string; ref: string }
  | { card: { ref: string; url: string; sequence?: number; digest?: string } }
  /** A built-in app this profile is offered, by reference: read from the bundle the build carries, with no request. */
  | { builtIn: string };

/** What the install screen shows, from the checked bundle. Nothing is stored yet. */
export interface AppPreview {
  digest: string;
  ref: string;
  publisher: string;
  fingerprint: string;
  manifest: AppManifest;
  from: string;
  /** `icon.png`, checked square, or null. */
  icon: Uint8Array | null;
  /** Next to what is installed: `new`, `update`, `same`; `rollback` and `equivocation` are not installed. */
  install: "new" | "update" | "same" | "rollback" | "equivocation";
  /** The permissions the person is asked for: all of them for a new app, the added ones for an update. */
  asks: AppPermission[];
  run: AppRunStatus;
  listedBy: AppListedBy[];
  unknownPublisher: boolean;
  /**
   * The store the installed app takes its updates from (`InstalledApp.store`), when Install here ends that: a newer
   * version by URL or card unpins it, another store's listing pins it to that store (WISP 1200 § Updates and rollback).
   * The screen says so, as removing the store does. `name` is absent while no index of the store was read. `to`: the
   * store this screen's listing is from, which the app's updates then wait for instead; absent when they then come from
   * the publisher's links.
   */
  leavesStore?: { key: string; name?: string; to?: string };
  /** Read from the bundle this build carries (a built-in app): no server was asked for it, `from` notwithstanding. */
  carried?: true;
  /** This screen's bundle and source, for `install`: Install on it installs from where it said, whatever screen opened since. */
  stage: string;
}

export type AppCheckOutcome = "updated" | "ask" | "equivocation" | "none";
export interface AppCheckResult { ref: string; outcome: AppCheckOutcome; run: AppRunStatus }

/** What the runner gets: the checked entry and what the broker needs to answer the app. */
export interface AppRunEntry { ref: string; digest: string; version: string; title: string; permissions: AppPermission[]; view: AppViewMode; entry: string }

/** An app's storage in one scope, as the WISP's export file. */
export interface AppDataExport { ghostlyAppData: 1; app: string; scope: string; entries: Record<string, JsonValue> }
/** One scope of an app's storage as it is kept: each key with its value's JSON text, for an export file written as is. */
export interface AppDataExportText { app: string; scope: string; entries: [key: string, json: string][] }

export interface AppsHost {
  fetch: AppFetcher;
  /** Whether a scope other than `alone` is a 1:1 chat of this profile (its link id). */
  isChat(scope: string): boolean;
  /** Whether the scheduled checks may go out now (network on, not limited). */
  online(): boolean;
  now?: () => number;
  defaults?: readonly { url: string; key: string }[];
  /** The apps that come with this build (`BUILT_IN_APPS` when absent). */
  builtIns?: readonly BuiltInApp[];
  /**
   * The bundle this build carries for a built-in app: a file of the client itself, read with no request to any server
   * but the client's own. Whatever it returns is checked whole against the entry's digest and reference. Absent: this
   * build carries none, and no built-in app is offered.
   */
  readBuiltIn?(app: BuiltInApp): Promise<Uint8Array>;
  /**
   * After every update check (the scheduled one included), once an app's damaged files were dropped (it needs its
   * files now), and once its missing files were fetched back: the pages read the installed apps again. `stores`: the
   * stores were read again too (the update check), so the pages read them again as well.
   */
  checked?(results: AppCheckResult[], stores?: boolean): void;
}

/**
 * `store`: fetched from that store's listing, so installing it pins its updates to that store. `revocations`: its
 * publisher's, read beside it when it was fetched (Install refuses a version they stop, and the record starts with them).
 * `asks`: what the last install screen of it listed (`AppPreview.asks`), for an Install that does not say. `leaves`: the
 * store whose hold on the app's updates that screen said Install ends (`AppPreview.leavesStore`), if any.
 */
interface Staged { bundle: AppBundle; bytes: Uint8Array; from: string; store?: string; revocations: SignedAppRevocation[]; asks: AppPermission[]; leaves?: string; at: number; carried?: true }
/**
 * The store whose hold on the app's updates installing it ends (`AppPreview.leavesStore`), as `install` writes the
 * record: an update not from the pinned store drops the pin, the same version from another store moves it there; the
 * same version by URL or card leaves the record as it is.
 */
function leftStore(installed: InstalledApp | undefined, install: string, fromStore: string | undefined): string | undefined {
  const pin = installed?.store;
  return pin !== undefined && fromStore !== pin && (install === "update" || (install === "same" && fromStore !== undefined)) ? pin : undefined;
}
/** What a staged bundle is kept under (`AppPreview.stage`): one install screen's version and source, so another screen of it does not change it. */
const stagedKey = (digest: string, from: string, store: string | undefined) => `${digest}\n${from}\n${store ?? ""}`;

/**
 * `run` on every item, at most `limit` at a time (the next one starts when one ends): one promise per item, in the
 * items' order, whatever order they end in.
 */
function pooled<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R>[] {
  const ends: { resolve: (value: R) => void; reject: (error: unknown) => void }[] = [];
  const out = items.map((_, i) => new Promise<R>((resolve, reject) => { ends[i] = { resolve, reject }; }));
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { ends[i]!.resolve(await run(items[i]!)); } catch (error) { ends[i]!.reject(error); }
    }
  };
  for (let w = 0; w < Math.min(limit, items.length); w++) void worker();
  return out;
}

/** A jsDelivr URL, which this client reads only at a full commit (`isAppFetchUrl`): its bytes never move on. */
const isPinnedAppUrl = (u: string): boolean => new URL(u).hostname.toLowerCase() === "cdn.jsdelivr.net";

/**
 * A listing's URLs this client reads, in order, a jsDelivr copy first: one this client reads names a full commit, so it
 * holds exactly the version the store reviewed, where a raw `HEAD` may have moved on to one it has not (WISP 1200 §
 * Stores), and a 16 MiB bundle is not downloaded only to be skipped.
 */
function listingUrls(urls: readonly string[]): string[] {
  const readable = urls.filter(isAppFetchUrl);
  return [...readable.filter(isPinnedAppUrl), ...readable.filter((u) => !isPinnedAppUrl(u))];
}

/**
 * The held index with what a newer index of the store removes and revokes, that newer one refused for its `expires` alone
 * (this device's clock behind the store's): its takedowns still stop the apps they name, and a listing it removed no
 * longer installs, while nothing it adds is taken. The held index itself when it adds nothing: a read that changes
 * nothing is not written. Its `sequence` and digest stay the held one's, so the newer index is taken whole once it reads.
 */
function withTakedowns(held: AppStoreIndex, newer: AppStoreIndex): AppStoreIndex {
  const removal = (r: { ref: string; digest: string }) => `${r.ref} ${r.digest}`;
  const removals = new Set(held.removed.map(removal));
  const removed = newer.removed.filter((r) => !removals.has(removal(r)));
  const revocations = new Set(held.revoked.map(appRevocationId));
  const revoked = newer.revoked.filter((r) => !revocations.has(appRevocationId(r)));
  if (!removed.length && !revoked.length) return held;
  const gone = new Set(removed.map(removal));
  return { ...held, apps: held.apps.filter((l) => !gone.has(removal(l))), removed: [...held.removed, ...removed], revoked: [...held.revoked, ...revoked] };
}

/**
 * A read that failed for a reason that may pass: offline, the host not reached or too slow, its own trouble (5xx, 429,
 * its own timeout 408), as the install screen says it with Try again (apps/ui lib/apps/errors.ts `appErrorRetryable`).
 */
const passing = (error: unknown): boolean => error instanceof AppFetchError
  && (error.code === "offline" || error.code === "network" || error.code === "slow" || (error.status ?? 0) >= 500 || error.status === 429 || error.status === 408);

/**
 * What one app's revocation reads in an update check met (`readRevocations`): some host answered at a place that can
 * change (not a file at a commit, which holds nothing new), some read failed for a passing reason.
 */
interface RevocationsReach { answered: boolean; failed: boolean }

/** An error whose message starts with its code (`<code>: words`), as it crosses the engine's RPC. */
function fail(code: string, words: string): never {
  throw new Error(`${code}: ${words}`);
}

/**
 * Refusals of a bundle whose detail is the bundle's own text (a file path, key names), not Ghostly's words: said
 * without it, as a dialog shows the detail behind its ⓘ inside Ghostly's own box.
 */
const BUNDLE_WORDS: ReadonlySet<string> = new Set(["bad-path", "unknown-key", "path-collision", "files-unsorted", "file-hash"]);

/** A bundle refused by `readAppBundleAsync`, as the engine throws it. */
function refuseBundle(read: { reason: string; detail?: string }): never {
  const detail = read.detail && !BUNDLE_WORDS.has(read.reason) ? ` (${read.detail})` : "";
  fail(read.reason, `This is not an app Ghostly can install${detail}`);
}

/**
 * The key, in `STORES.settings`, of what the person did about the apps that come with Ghostly (one of
 * `PROFILE_SETTINGS_KEYS`: "Clear all data" drops it, and the profile is offered them as a new one is).
 */
export const BUILT_IN_APPS_KEY = "appBuiltIns";
/** The built-in apps the person removed, by reference, and when (WISP 1200 § Built-in apps: removing sticks). */
export interface BuiltInAppMarks { removed: Record<string, number> }
/** A built-in app this profile is offered: one the person has neither installed nor removed. Nothing of it is stored. */
export interface BuiltInAppOffer { ref: string; publisher: string; name: string; fingerprint: string; digest: string; url: string; title: string; tagline: string }

/** The marks as kept, read with nothing taken on trust: a record that is not one is no mark. */
function builtInMarks(kept: unknown): BuiltInAppMarks {
  const removed: Record<string, number> = {};
  const held = (kept as { removed?: unknown } | null | undefined)?.removed;
  if (held && typeof held === "object") for (const [ref, at] of Object.entries(held)) if (isAppRef(ref) && typeof at === "number") removed[ref] = at;
  return { removed };
}

/** Queues, on the settings store of an open transaction, a change of the built-in apps' marks. */
function markBuiltIns(settings: IDBObjectStore, change: (marks: BuiltInAppMarks) => void): void {
  const read = settings.get(BUILT_IN_APPS_KEY);
  read.onsuccess = () => {
    const marks = builtInMarks(read.result);
    change(marks);
    settings.put(marks, BUILT_IN_APPS_KEY);
  };
}

/**
 * The key, in `STORES.settings`, of the digests of the bundles this profile may hold in file storage (one of
 * `PROFILE_SETTINGS_KEYS`): each one is noted before its bytes are written. File storage lists no files, and a bundle is
 * written or removed in a step of its own beside its app's record: a page gone between the two leaves one no record
 * names, which the next start finds here and removes.
 */
export const APP_BUNDLES_KEY = "appBundles";

/** The digests as kept, read with nothing taken on trust. */
function bundleDigests(kept: unknown): string[] {
  return Array.isArray(kept) ? kept.filter((d): d is string => typeof d === "string" && isAppHash(d)) : [];
}

/** Changes the digests noted (`APP_BUNDLES_KEY`), read and written in one transaction (`tx`, on the settings). */
async function noteBundles(tx: IDBTransaction, change: (noted: Set<string>) => void): Promise<void> {
  const settings = tx.objectStore(STORES.settings);
  const read = settings.get(APP_BUNDLES_KEY);
  read.onsuccess = () => {
    const before = bundleDigests(read.result);
    const noted = new Set(before);
    change(noted);
    // Nothing changed: no write, so a profile that never held a bundle gets no record (and "Clear all data" keeps none).
    if (noted.size !== before.length || before.some((d) => !noted.has(d))) settings.put([...noted], APP_BUNDLES_KEY);
  };
  await done(tx);
}

/**
 * The key, in `STORES.settings`, of the revocations this profile verified, by app reference (one of
 * `PROFILE_SETTINGS_KEYS`: only "Clear all data" drops them). A client keeps every revocation it verified (WISP 1200 §
 * Publisher keys): kept beside the app's record, not in it, so Uninstall leaves them and the same version from a copy at
 * another URL, with no `ghostly-revoke.json` beside it, is still refused.
 */
export const APP_REVOCATIONS_KEY = "appRevocations";
/**
 * Revocations kept there: at most `each` of one app and `all` in all, dropped from the publisher holding the most past
 * its `reserve` (see `keepRevocations`). A revocation is at most about 3.5 KiB (64 digests and a reason).
 */
const REVOCATIONS_KEPT = { each: 64, all: 1024, reserve: 4 } as const;

/**
 * The revocations as kept, by reference, in the order they were last added to (`all`), and those of `ref` (`mine`), each
 * signature checked again (`checked` holds the ones this engine verified already): a restored profile's were kept by
 * another, or by none, so an entry that is not one of that app's publisher is none. The other apps' lists are left as
 * kept, unread: each is read when its own app asks (a revocation's read is about 0.15 ms, and the 1024 kept at most held
 * the page's thread 160 ms at every install screen).
 */
function keptRevocations(kept: unknown, ref: string, checked: AppRevocationsChecked): { mine: SignedAppRevocation[]; all: ReadonlyMap<string, unknown[]> } {
  if (typeof kept !== "object" || kept === null) {
    const all = keptLists(kept);
    return { mine: keptOf(all, ref, checked), all };
  }
  let held = keptChecked.get(kept);
  if (!held) keptChecked.set(kept, held = { all: keptLists(kept), mine: new Map() });
  let mine = held.mine.get(ref);
  if (!mine) held.mine.set(ref, mine = keptOf(held.all, ref, checked));
  return { mine, all: held.all };
}

/**
 * Each value read's lists (`keptLists`), gone through once, and each app's among them once checked (`keptOf`): the
 * installed list, an update check and a running app's calls judge every app with the same value (up to 1024 references,
 * each decoded again for each app before, and an app's own checked again for its view and for its run, at every list). A
 * value written is read anew.
 */
const keptChecked = new WeakMap<object, { all: ReadonlyMap<string, unknown[]>; mine: Map<string, SignedAppRevocation[]> }>();

/** The revocations as kept, by reference, each app's list left unread (`keptRevocations`). */
function keptLists(kept: unknown): Map<string, unknown[]> {
  const all = new Map<string, unknown[]>();
  if (Array.isArray(kept)) {
    for (const entry of kept) if (Array.isArray(entry) && isAppRef(entry[0]) && Array.isArray(entry[1]) && entry[1].length) all.set(entry[0], entry[1]);
  }
  return all;
}

/** Those of `ref` among the revocations as kept (`keptRevocations`). */
function keptOf(all: ReadonlyMap<string, unknown[]>, ref: string, checked: AppRevocationsChecked): SignedAppRevocation[] {
  return (all.get(ref) ?? []).flatMap((r: unknown) => {
    const read = readAppRevocationShape(r);
    return read.ok && read.revocation.statement.app === ref && read.revocation.signature.key === appRefPublisher(ref)
      && verifyAppRevocation(read.revocation, checked).ok ? [read.revocation] : [];
  });
}

/**
 * A store index's listings of this app, in the index's order. A store lists up to 4096 apps (`APP_STORE_LIMITS.apps`),
 * almost all of them ones the person did not install, and the Apps list, the update check and an install look up each
 * installed app in every store: the listings are gone through once per index, not once per app. An index is never
 * changed in place (a new one is a new list).
 */
function listingsOf(index: AppStoreIndex | undefined, ref: string): readonly AppListing[] {
  if (!index) return [];
  let byRef = listingsByRef.get(index.apps);
  if (!byRef) {
    listingsByRef.set(index.apps, byRef = new Map());
    for (const listing of index.apps) {
      const same = byRef.get(listing.ref);
      if (same) same.push(listing);
      else byRef.set(listing.ref, [listing]);
    }
  }
  return byRef.get(ref) ?? [];
}

const listingsByRef = new WeakMap<readonly AppListing[], Map<string, AppListing[]>>();

/**
 * Queues, on the settings store of an open transaction, these revocations of each app (by reference) kept with the others
 * (each once): one read and one write for them all, as two calls in one transaction would each read the value before
 * either wrote, and the second would drop the first's. The ones added go last, kept already or not: past
 * `REVOCATIONS_KEPT.each`, the others are dropped first, those kept longest ago first. `written`: as the changed value
 * is put.
 */
function keepRevocations(settings: IDBObjectStore, adds: ReadonlyMap<string, readonly SignedAppRevocation[]>, checked: AppRevocationsChecked, written: () => void): void {
  if (![...adds.values()].some((add) => add.length)) return;
  const read = settings.get(APP_REVOCATIONS_KEY);
  read.onsuccess = () => {
    const kept = keptLists(read.result);
    let changed = false;
    for (const [ref, add] of adds) {
      const before = keptOf(kept, ref, checked);
      const merged = new Map(before.map((r) => [canonicalJson(r), r]));
      for (const r of add) {
        if (r.statement.app !== ref) continue;
        merged.delete(canonicalJson(r));
        merged.set(canonicalJson(r), r);
      }
      if (merged.size === before.length) continue;
      kept.delete(ref);
      kept.set(ref, [...merged.values()].slice(-REVOCATIONS_KEPT.each));
      changed = true;
    }
    if (!changed) return;
    // Past the cap, room is made from the publisher that holds the most past its reserve (on a tie, the one kept longest
    // ago), from its apps kept longest ago, down to its reserve: one publisher's revocations of its own apps never push out
    // another's. With none past it, from the publisher kept last: many publishers holding a few each refuse room to one
    // more, and never push out the newest few of a publisher kept before them.
    const held = new Map<string, number>();
    let all = 0;
    for (const [r, list] of kept) {
      held.set(appRefPublisher(r), (held.get(appRefPublisher(r)) ?? 0) + list.length);
      all += list.length;
    }
    const past = (publisher: string) => (held.get(publisher) ?? 0) - REVOCATIONS_KEPT.reserve;
    while (all > REVOCATIONS_KEPT.all) {
      let most = "";
      for (const publisher of held.keys()) if (past(publisher) > Math.max(past(most), 0)) most = publisher;
      const entries = [...kept];
      const [other, list] = most ? entries.find(([r]) => appRefPublisher(r) === most)! : entries[entries.length - 1]!;
      const drop = Math.min(list.length, all - REVOCATIONS_KEPT.all, most ? past(most) : Infinity);
      all -= drop;
      held.set(appRefPublisher(other), held.get(appRefPublisher(other))! - drop);
      if (drop === list.length) kept.delete(other); else kept.set(other, list.slice(drop));
    }
    written();
    settings.put([...kept], APP_REVOCATIONS_KEY);
  };
}

const builtInRef = (app: BuiltInApp) => appRef(app.publisher, app.name);

/**
 * The entries of the built-in list this profile is offered (WISP 1200 § Built-in apps): each reference once, not
 * installed (`installed`, by reference) and not removed by the person. An entry that is not a whole one (its key, its
 * name, its digest, a URL off the list of `appFetch.ts`, no title or tagline) is skipped, as a build with no bundle
 * for it would be.
 */
export function builtInsDue(list: readonly BuiltInApp[], installed: ReadonlySet<string>, marks: BuiltInAppMarks): BuiltInApp[] {
  const due = new Map<string, BuiltInApp>();
  for (const app of list) {
    if (!isAppKey(app.publisher) || !isAppHash(app.digest) || !isAppFetchUrl(app.url) || !app.title || !app.tagline) continue;
    const ref = builtInRef(app);
    if (!isAppRef(ref) || due.has(ref) || installed.has(ref) || marks.removed[ref] !== undefined) continue;
    due.set(ref, app);
  }
  return [...due.values()];
}

/**
 * Why a pasted link is not read: a github.com page that is neither a repository nor a file of one (`github-link`), so
 * the person is not told GitHub is off the list; any other host (`host`).
 */
function notReadable(url: unknown, words: string): never {
  if (typeof url === "string" && isGitHubPage(url)) fail("github-link", "Paste the repository's link, or the link to its app file");
  fail("host", words);
}

/**
 * A pasted link Ghostly reads, with a query or a fragment, is refused (`private-link`): a private repository's file link
 * carries its read token in the query, and the link an app is installed from goes on the card a contact receives. A
 * github.com page's query never reaches the file read (`appPasteUrl` makes that link anew).
 */
function refusePrivateLink(url: unknown): void {
  if (typeof url !== "string" || isGitHubPage(url)) return;
  let href: string;
  try { href = new URL(url.trim()).href; } catch { return; }
  if (/[?#]/.test(href)) fail("private-link", "This link carries a query or a fragment, as a private repository's file link does: publish the app in a public repository and paste its link");
}

const versionOf = (manifest: AppManifest, digest: string): AppVersion => ({ ref: appRef(manifest.publisher, manifest.name), sequence: manifest.sequence, digest });
/**
 * Whether a bundle is the one an installed record names: its signed manifest's reference, publisher and sequence, the
 * record's manifest that one whole, and no grant beyond what that manifest asks. A record is written as a restored
 * profile holds it; only its digest was checked.
 */
const bundleFits = (app: InstalledApp, manifest: AppManifest): boolean =>
  versionOf(manifest, app.digest).ref === app.ref && manifest.publisher === app.publisher && manifest.sequence === app.sequence
  && canonicalJson(manifest) === canonicalJson(app.manifest) && app.permissions.every((p) => manifest.permissions.includes(p));
const byteLength = (text: string) => utf8Encode(text).length;

/** The app with these revocations merged into the ones it holds, each kept once. */
function withRevocations(app: InstalledApp, read: readonly SignedAppRevocation[]): InstalledApp {
  const merged = new Map((app.revocations ?? []).map((r) => [canonicalJson(r), r]));
  for (const r of read) merged.set(canonicalJson(r), r);
  return merged.size ? { ...app, revocations: [...merged.values()] } : app;
}

/**
 * At most this many `InstalledApp.formerSources`: past the first version's own (its URL and its 8 sources) room for a
 * few moves, each one more `ghostly-revoke.json` read per check at most. The first met are kept, not the last: a
 * version signed with a stolen key, and the ones after it, cannot push the publisher's own places out by naming many.
 */
const FORMER_SOURCES_KEPT = 16;

/** `InstalledApp.formerSources` as kept: a list, at most `FORMER_SOURCES_KEPT`. */
const formerOf = (app: InstalledApp): string[] => Array.isArray(app.formerSources) ? app.formerSources.slice(0, FORMER_SOURCES_KEPT) : [];

/** Where a waiting update's publisher's revocations are read: where it was found and the sources it names (at most a manifest's). */
const pendingUrlsOf = (app: InstalledApp): string[] => app.pending ? [app.pending.from, ...(app.pending.manifest.sources ?? []).slice(0, APP_BUNDLE_LIMITS.sources)] : [];

/**
 * Where an installed app's publisher's revocations are read: where it came from, the sources it names, its earlier ones,
 * and the waiting update's own places (Accept judges it with what the record holds).
 */
function revocationUrlsOf(installed: InstalledApp | undefined): string[] {
  return installed ? [installed.from, ...(installed.manifest.sources ?? []), ...formerOf(installed), ...pendingUrlsOf(installed)] : [];
}

/**
 * `pinnedRevocations` kept: at most this many (64 apps' earlier places), and of their lists at most `bytes` in all.
 * Past them none is added (none dropped for it, which the next check would ask again first): the others are asked at
 * every check.
 */
const PINNED_REVOCATIONS_KEPT = { max: 1024, bytes: 1024 * 1024 } as const;

/** `InstalledApp.formerSources` once another version replaces `installed`: its own first, then where it came from and the sources it named. */
function formerSourcesOf(installed: InstalledApp | undefined): string[] | undefined {
  const kept = new Set<string>();
  for (const url of installed ? [...formerOf(installed), installed.from, ...(installed.manifest.sources ?? [])] : []) {
    if (kept.size >= FORMER_SOURCES_KEPT) break;
    if (isAppFetchUrl(url)) kept.add(besideUrl(url, "ghostly-revoke.json"));
  }
  return kept.size ? [...kept] : undefined;
}

/** Of these revocations, the ones that stop one of these versions. */
function stopping(versions: readonly AppVersion[], revocations: readonly SignedAppRevocation[]): SignedAppRevocation[] {
  return revocations.filter((r) => versions.some((v) => appRevocationFor(v, [r])));
}

/**
 * Of these stores' indexes, the revocations that name this app: each store's `revoked` (up to 4096 entries, almost all of
 * other apps) is read by app once (`appRevocationsNaming`), not tried whole against every installed app.
 */
function storesRevoking(stores: Iterable<AddedAppStore>, ref: string): SignedAppRevocation[] {
  return [...stores].flatMap((s) => appRevocationsNaming(s.index?.revoked ?? [], ref));
}

/**
 * What installing `version` over `installed` does, for the install screen and for Install alike: the update rule, and an
 * equivocation for another bundle at the number of the update waiting (two different versions of that number exist).
 */
function installDecision(installed: InstalledApp | undefined, version: AppVersion): ReturnType<typeof appUpdateDecision> | "new" {
  if (!installed) return "new";
  if (installed.pending && installed.pending.sequence === version.sequence && installed.pending.digest !== version.digest) return "equivocation";
  return appUpdateDecision(installed, version);
}

/**
 * Whether `now` is still the record `was`: the same install, version, waiting update, files and mark. A store pinned or
 * unpinned meanwhile is not a change here: the update check unpins on its own (`removeStore`), and keeps a pin made
 * meanwhile (`putAppIfUnchanged`'s `pinned`).
 */
function sameRecord(now: InstalledApp | undefined, was: InstalledApp | undefined): boolean {
  if (!was) return !now;
  return !!now && now.installedAt === was.installedAt && now.digest === was.digest && now.pending?.digest === was.pending?.digest
    && now.bytes === was.bytes && now.equivocation?.digest === was.equivocation?.digest;
}

/**
 * The record written with the store its updates come from now (`store`: a store's key; none, from anywhere), for a
 * write that does not set it (the update check: the app pinned, moved or unpinned meanwhile). A newer version waiting
 * on it was found under the store the record had: pinned or moved since, it was found under another rule and does not
 * wait (as `versionRecord` keeps one only while the store is unchanged; Update would say the store no longer lists it);
 * unpinned since, it waits (a valid newer version is one under that rule too, as `removeStore` keeps it). Both callers
 * call it only when the store changed, so `store === found` is a defensive case: the rule unchanged, it would wait.
 */
function storedUnder(app: InstalledApp, store: string | undefined): InstalledApp {
  const { store: found, pending, ...rest } = app;
  return { ...rest, ...(store !== undefined && { store }), ...(pending && (store === undefined || store === found) && { pending }) };
}

/** Whether two records of an app differ in nothing but `checkedAt`. */
function sameExceptChecked(a: InstalledApp, b: InstalledApp): boolean {
  try { return canonicalJson({ ...a, checkedAt: 0 }) === canonicalJson({ ...b, checkedAt: 0 }); } catch { return false; }
}

/** Rows of one app (`[ref]`), or of one app in one scope (`[ref, scope]`), in `STORES.appStorage`, counter rows included. */
const rowsOf = (...prefix: string[]) => IDBKeyRange.bound(prefix, [...prefix, []]);
/** The app's own rows of one scope: its counter row left out. */
const keysOf = (ref: string, scope: string) => IDBKeyRange.bound([ref, scope, COUNT_KEY], [ref, scope, []], true);

/** U+FFFD, what the broker puts in place of a lone surrogate (`withoutLoneSurrogates`). */
const REPLACEMENT = String.fromCodePoint(0xfffd);
/** A key as the broker lists it to an app: each lone surrogate (half an emoji, cut by `slice`) as U+FFFD. */
const asListed = (key: string) => key.replace(/\p{Cs}/gu, REPLACEMENT);
/** Whether a key holds a lone surrogate. */
const isLone = (key: string) => /\p{Cs}/u.test(key);

/** A scope's counter row (`COUNT_KEY`). */
const counterRow = (ref: string, scope: string, count: AppScopeCount): AppStorageRow => ({ ref, scope, key: COUNT_KEY, value: JSON.stringify(count), size: 0 });

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("App storage failed"));
  });
}

/**
 * The manifest of a bundle's first bytes, unchecked: only to see whether a source holds something newer before reading
 * all of it. Whatever it says, the whole bundle is checked before anything is kept.
 */
export function peekAppManifest(bytes: Uint8Array): { ref: string; sequence: number; digest: string } | null {
  const magic = utf8Encode(APP_BUNDLE_MAGIC);
  if (bytes.length < magic.length + 4 || !magic.every((b, i) => bytes[i] === b)) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(magic.length);
  if (length > APP_BUNDLE_LIMITS.manifestBytes || bytes.length < magic.length + 4 + length) return null;
  const manifestBytes = bytes.subarray(magic.length + 4, magic.length + 4 + length);
  try {
    const manifest = JSON.parse(utf8Decode(manifestBytes)) as Partial<AppManifest>;
    const ref = typeof manifest.publisher === "string" && typeof manifest.name === "string" ? appRef(manifest.publisher, manifest.name) : "";
    if (!isAppRef(ref) || typeof manifest.sequence !== "number" || !Number.isSafeInteger(manifest.sequence)) return null;
    return { ref, sequence: manifest.sequence, digest: appDigest(manifestBytes) };
  } catch { return null; }
}

/** `length` bytes of a stored file from `at`, or null where it ends before them. */
async function readStored(files: FileBytes, id: string, at: number, length: number): Promise<Uint8Array | null> {
  const out = new Uint8Array(length);
  for (let done = 0; done < length;) {
    const part = await files.read(id, at + done, Math.min(FILE_BYTES_STEP, length - done));
    if (!part.length) return null;
    out.set(part, done);
    done += part.length;
  }
  return out;
}

/** Where a bundle's manifest ends, from its first bytes, or null when they are not a bundle's or name a manifest too long. */
function peekManifestEnd(bytes: Uint8Array): number | null {
  const magic = utf8Encode(APP_BUNDLE_MAGIC);
  if (bytes.length < magic.length + 4 || !magic.every((b, i) => bytes[i] === b)) return null;
  const end = magic.length + 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(magic.length);
  return end <= PEEK_BYTES ? end : null;
}

export class Apps {
  private readonly staged = new Map<string, Staged>();
  /** Bundles read back and checked, by digest, least recently used first (`BUNDLES_KEPT`): the ones running are read once, not on every `file`. */
  private readonly verified = new Map<string, AppBundle>();
  /** When a running app last used its bundle, by digest (`BUNDLES_KEPT`): an icon drawn is not a use. */
  private readonly runUsed = new Map<string, number>();
  /** Reads of a bundle under way, by digest: icons drawn at once share one read. */
  private readonly verifying = new Map<string, Promise<AppBundle>>();
  /** Reads of a bundle's URL under way: an install screen opened again waits on the read the closed one began, not on a second. */
  private readonly bundleReads = new Map<string, Promise<{ bundle: AppBundle; bytes: Uint8Array }>>();
  /**
   * The last write of a bundle under way, by digest: a second write of the same files (Open while the update check
   * fetches them, two Installs) waits for it and finds them stored, never removing the file the first one is filling.
   */
  private readonly bundleWrites = new Map<string, Promise<BundleFile>>();
  /**
   * Fetches of an installed app's files under way, by `ref digest`: Open or Get its files while the update check fetches
   * them waits for that fetch, with no download, hash or read-back of its own.
   */
  private readonly filesFetches = new Map<string, Promise<AppRunStatus>>();
  /**
   * The `icon.png` of each checked bundle, by digest (at most 256 KiB and 1024 × 1024 pixels, or null for none): every icon shown on the Apps
   * page, in a chat's cards and in the composer's Apps is read without the whole bundle again.
   */
  private readonly icons = new Map<string, Uint8Array | null>();
  /** Reads of an icon from its stored bundle under way, by digest: cards of one app drawn at once share one read. */
  private readonly iconReads = new Map<string, Promise<Uint8Array | null>>();
  /** What each `ref\0scope` holds, read once from its counter row and kept in step by the writes here. */
  private readonly usage = new Map<string, AppScopeCount>();
  private readonly queues = new Map<string, Promise<unknown>>();
  /** The keys read of each `ref\0scope` running, and the one every call made while it runs shares after it. */
  private readonly keyReads = new Map<string, { running: Promise<string[]>; next?: Promise<string[]> }>();
  /**
   * The keys of each `ref\0scope` kept with a lone surrogate, read once (`loneKeysOf`): the broker takes no new one, so
   * they only go, kept in step by the writes here.
   */
  private readonly loneKeys = new Map<string, { keys: Set<string>; read: Promise<Set<string>> }>();
  /** Uninstalls begun per reference, for this engine's life: a storage write that waited its turn across one is refused. */
  private readonly uninstalls = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Drops what `staged` holds past `STAGED.ms`, set while it holds anything: a closed install screen sends no call. */
  private sweep: ReturnType<typeof setTimeout> | null = null;
  /** The store `previewStore` last read and checked, for Add to take within `STAGED.ms` without reading it again. */
  private previewed: { url: string; index: AppStoreIndex; digest: string; at: number } | null = null;
  /** Drops `previewed` past `STAGED.ms`: an index is up to 4 MiB, and a closed Add screen sends no call. */
  private previewedSweep: ReturnType<typeof setTimeout> | null = null;
  private checking: Promise<AppCheckResult[]> | null = null;
  /** `checking` checks only some apps (`schedule`): a whole check asked meanwhile runs after it. */
  private checkingSome = false;
  /** Checks in a row in which an app's publisher's files could not be reached at all (`checkApp`); 0 after one that reached them all. */
  private unreachedChecks = 0;
  /** The stores whose last read (`refreshStores`) failed for a reason that may pass, its copy not read either. */
  private unreachedStores = new Set<string>();
  /** The apps the last check could not reach (`checkApp`), by reference: the scheduled retry checks only these. */
  private unreachedRefs = new Set<string>();
  /**
   * Runs the person started with Run anyway (`<ref> <digest>`): a removal does not cut them off. Only that run's: dropped
   * when the version starts without it, when a call finds it no longer removed, and at Uninstall.
   */
  private readonly anyway = new Set<string>();
  /** The apps started here (`entry`), for this engine's life: one of them uninstalled since may still have a frame open. */
  private readonly ran = new Set<string>();
  /**
   * The versions started here (`entry`), by reference: digest to `sequence`, for this engine's life. A frame goes on
   * running the version it started with whatever is installed since, so that version is the one judged when it asks.
   */
  private readonly started = new Map<string, Map<string, number>>();
  private views: Promise<AppStoreView[]> | null = null;
  private readonly held = new Map<string, Promise<InstalledApp | undefined>>();
  private heldStores: Promise<Map<string, AddedAppStore>> | null = null;
  /**
   * The revocations this profile keeps (`APP_REVOCATIONS_KEY`) as read, each app's among them checked once for that
   * value (`keptChecked`): every call of a running app (storage, files, frames) judges with them, and read and checked
   * again at each, 64 of its own made a call take about 3 ms where it took 0.3. Only this engine writes them (one peer
   * per profile): each write here drops them (`keptWritten`), as a stop does, and the next call reads them again.
   */
  private keptHeld: Promise<unknown> | null = null;
  private readonly keptWritten = (): void => { this.keptHeld = null; };
  /**
   * Listing URLs whose peek showed nothing to take (`<store> <ref> <url>` → `seen`: `<index digest> <listed digest>
   * <pin> <installed digest> <waiting digest>`, and when): the same index listing the same, for the same app, is not
   * peeked again at every check. A URL pinned to a commit (`isPinnedAppUrl`) never changes, so its miss lasts while
   * `seen` does; any other may (a raw HEAD still cached at the old version when the store signed its index, then
   * caught up), so its miss lasts an hour, as `refusedReads` do, and the next check after that peeks it again. Only the
   * ones the last check read or wrote stay (`listingsRead`): a store that lists new URLs at each index does not grow
   * them, and none the index still lists goes (with a count kept, the oldest going first, a check of more than that
   * dropped each before it was read, and peeked every one again). A store's go when it is removed.
   */
  private readonly listingMisses = new Map<string, { seen: string; at: number }>();
  /** The `listingMisses` the update check running now read or wrote; null outside a check. */
  private listingsRead: Set<string> | null = null;

  private missListing(missed: string, seen: string): void {
    this.listingMisses.set(missed, { seen, at: this.now() });
    this.listingsRead?.add(missed);
  }
  /** `url`'s peek for `missed` showed nothing to take against `seen`, and is not due again (`listingMisses`). */
  private listingMissed(missed: string, seen: string, url: string): boolean {
    const miss = this.listingMisses.get(missed);
    return miss?.seen === seen && (isPinnedAppUrl(url) || this.checkedWithin(miss.at, APP_CHECK_TIMINGS.freshMs));
  }
  /**
   * URLs whose whole read the update check, or a fetch of missing files, refused (a file hash that does not hold, a bad
   * signature, too large, another version under a number held), with the digest their peek showed then: the same peek
   * there is not read whole again at every check or Open, for an hour (a fixed upload of the same version keeps its
   * manifest). At most `REFUSED_READS_KEPT`, the oldest going first. `clash`: refused for its number only, not its bytes.
   */
  private readonly refusedReads = new Map<string, { digest: string; at: number; clash?: true }>();

  private refuseRead(url: string, digest: string, clash = false): void {
    this.refusedReads.delete(url);
    this.refusedReads.set(url, clash ? { digest, at: this.now(), clash } : { digest, at: this.now() });
    for (const old of this.refusedReads.keys()) { if (this.refusedReads.size <= REFUSED_READS_KEPT) break; this.refusedReads.delete(old); }
  }
  /**
   * What a URL at a commit (`isPinnedAppUrl`) held when an install screen read it whole and refused it (another app, an
   * older version, another build than named): such a URL never changes, so the screen opened again judges this and does
   * not download it again. At most `REFUSED_READS_KEPT`, the oldest going first.
   */
  private readonly pinnedHolds = new Map<string, { ref: string; sequence: number; digest: string }>();

  private holdPinned(url: string, { ref, sequence, digest }: AppVersion): void {
    this.pinnedHolds.delete(url);
    this.pinnedHolds.set(url, { ref, sequence, digest });
    if (this.pinnedHolds.size > REFUSED_READS_KEPT) this.pinnedHolds.delete(this.pinnedHolds.keys().next().value!);
  }
  /**
   * The index a store's own URL served at its last read when it was not taken (behind the copy the person took, at a
   * commit): by store key, with that URL. The same bytes there again are not checked whole at every refresh.
   */
  private readonly behindReads = new Map<string, { url: string; index: AppStoreIndex; digest: string }>();
  /**
   * The index a held store's URL served at its last read when it was refused (a bad signature, dated too far ahead of a
   * late clock...), by `<store key> <url>`, with its signature file: the same bytes under the same signature are refused
   * again by their digest, not read whole at every refresh. One refused for its `expires` alone is refused so only while
   * that is still too far ahead; then it is read whole, never taken from here. At most `REFUSED_READS_KEPT`, the oldest
   * going first; a store's go when it is removed.
   */
  private readonly refusedIndexes = new Map<string, { digest: string; sig: string; read: Extract<AppStoreRead, { ok: false }> }>();
  /** `ghostly-revoke.json` files checked, by the SHA-256 of their bytes and the app read (`<digest> <ref>`): that app's revocations in it, and the bytes the list counts for. */
  private readonly revocationFiles = new Map<string, { revocations: SignedAppRevocation[]; bytes: number }>();
  /**
   * The `revocationFiles` the last update check read, and the one running now (null outside a check): past
   * `REVOCATION_FILES_KEPT.max` only the others go. With the oldest going first, a check of more files than that (22
   * apps with three places each) dropped each before it was read again, and every file was parsed again at each check.
   */
  private revocationFilesChecked = new Set<string>();
  private revocationFilesRead: Set<string> | null = null;
  /** Whether every entry of a `ghostly-revoke.json` verified, by the SHA-256 of its bytes: at most `REVOCATION_VERDICTS_KEPT`. */
  private readonly revocationVerdicts = new Map<string, boolean>();
  /**
   * While an update check runs (`checkNow`), the `ghostly-revoke.json` files it read, by the SHA-256 of their bytes:
   * their revocations by app (null: refused), so the apps of one publisher that share a file have it parsed once. At
   * most `REVOCATION_FILES_KEPT.bytes` of files, the oldest dropped first; none outside a check.
   */
  private revocationSplits: Map<string, { bytes: number; split: Promise<Map<string, SignedAppRevocation[]> | null> }> | null = null;
  /**
   * While an update check runs (`checkNow`), the `ghostly-revoke.json` files it downloaded, by URL: the apps of one
   * publisher kept in one folder share a file, which is downloaded once in a check, not once per app. At most
   * `REVOCATION_FILES_KEPT.bytes` of files, the oldest dropped first (one dropped is downloaded again); none outside a check.
   */
  private revocationReads: Map<string, { bytes: number; read: Promise<Uint8Array> }> | null = null;
  /**
   * The SHA-256 of each `ghostly-revoke.json` downloaded, by its bytes: `fetchRevocationsOnce` hands the same bytes to
   * every app of the folder in an update check, so the file is hashed once in a check, not once per app. Held only as
   * long as those bytes are (a check's downloads go with it); a hash that failed is not kept.
   */
  private readonly revocationIds = new WeakMap<Uint8Array, Promise<string>>();
  /**
   * What a `ghostly-revoke.json` at a commit (jsDelivr, `isPinnedAppUrl`) answered this engine for an app (`<url> <ref>`):
   * its verified revocations of that app, or null when none is published there. Such a file never changes. An app a
   * store updates leaves one at each version's commit among its earlier places (`formerSources`): the update check takes
   * those from here and does not ask them again, while where it comes from now and its sources are asked at every
   * check. Only the ones an installed app's places name stay (`checkNow`); at most `PINNED_REVOCATIONS_KEPT`.
   */
  private readonly pinnedRevocations = new Map<string, { revocations: SignedAppRevocation[] | null; bytes: number }>();
  private pinnedRevocationBytes = 0;
  /** Revocations read in a store's index or a `ghostly-revoke.json` and verified, by `appRevocationId`: at most `STORE_REVOCATIONS_KEPT`. */
  private readonly storeRevocations = new Set<string>();
  private readonly checkedRevocations: AppRevocationsChecked = {
    has: (id) => {
      if (!this.storeRevocations.delete(id)) return false;
      this.storeRevocations.add(id);
      return true;
    },
    add: (id) => {
      this.storeRevocations.add(id);
      if (this.storeRevocations.size > STORE_REVOCATIONS_KEPT) this.storeRevocations.delete(this.storeRevocations.values().next().value!);
    },
  };
  private stopped = false;
  /** Bundles written by this engine (`writeBundle`), by digest: one whose record is not written yet is not swept (`sweepBundles`). */
  private readonly written = new Set<string>();
  /** Bundle writes of this engine by digest: how many started, and how many still run (a read meanwhile may see part of one). */
  private readonly writes = new Map<string, { started: number; running: number }>();
  /** `bundleLength` of each installed version's manifest, by digest. */
  private readonly lengths = new Map<string, number>();
  /** The sweep of `start` while it runs: a bundle written meanwhile waits for it. */
  private sweeping: Promise<void> | null = null;

  constructor(private readonly host: AppsHost) {}

  /**
   * A write of the profile's database, refused once stopped: "Clear all data" stops the peer, then empties the store,
   * and a call still on its way (an app's storage write, a store's refresh, the update check) would write back into the
   * emptied profile. Asked with nothing awaited after it before the writes: one begun before the stop is in a
   * transaction older than the clear's, which takes what it wrote.
   */
  private async writing(names: string | string[]): Promise<IDBTransaction> {
    const db = await openDb();
    if (this.stopped) fail("storage", "The apps runtime stopped");
    return db.transaction(names, "readwrite");
  }

  private now(): number { return (this.host.now ?? Date.now)(); }
  private nowS(): number { return Math.floor(this.now() / 1000); }
  /** Checked less than `ms` ago. A mark ahead of the clock (the clock went back since) is not recent: it would stay so until the clock caught up. */
  private checkedWithin(at: number | undefined, ms: number): boolean {
    const age = at === undefined ? -1 : this.now() - at;
    return age >= 0 && age < ms;
  }
  /**
   * `url`'s whole read was refused within the hour while its peek showed `digest`: not downloaded again (`refusedReads`).
   * One refused as another version under a number held only while it still is (`twin`): once the waiting update it
   * clashed with is gone, or for the files of the very version installed, the same bytes are good.
   */
  private readRefused(url: string, digest: string, twin: boolean): boolean {
    const refused = this.refusedReads.get(url);
    return refused?.digest === digest && (!refused.clash || twin) && this.checkedWithin(refused.at, APP_CHECK_TIMINGS.freshMs);
  }
  /** Keeps a failed whole read of `url` refused for what its peek showed; a read that brought no bundle (the host down) is not kept. */
  private refuseFailedRead(url: string, digest: string, error: unknown): void {
    if (!(error instanceof AppFetchError) || error.code === "too-large") this.refuseRead(url, digest);
  }

  // ---------- life ----------

  /**
   * Preloads the default stores (no request) and removes the bundles no record names (`sweepBundles`), then checks for
   * updates soon after start and every 24 hours.
   */
  async start(): Promise<void> {
    this.stopped = false;
    await this.seedDefaults();
    await (this.sweeping = this.sweepBundles().catch(() => {}));
    this.schedule(APP_CHECK_TIMINGS.afterStartMs, true);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.sweep) clearTimeout(this.sweep);
    this.sweep = null;
    this.staged.clear();
    this.keepPreviewed(null);
    this.held.clear();
    this.heldStores = null;
    this.keptHeld = null;
    this.views = null;
  }

  private schedule(ms: number, atStart = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void (async () => {
        if (this.stopped) return;
        // The network off: the check is tried again soon (as the one after start, if it was that one), not a day later.
        if (!this.host.online()) return this.schedule(APP_CHECK_TIMINGS.offlineRetryMs, atStart);
        // Storage that failed this once (a lost IndexedDB connection): tried again soon, so the checks don't stop for good.
        const apps = await this.installed().catch(() => null);
        if (!apps) { if (!this.stopped) this.schedule(APP_CHECK_TIMINGS.offlineRetryMs, atStart); return; }
        // At start, the apps not checked within the hour; on a retry, the ones the last check could not reach and any
        // past its daily check: while one publisher is not reached, a reload or a retry does not ask every app's files
        // again (a 429 kept so). Every app otherwise.
        const due = atStart ? apps.filter((a) => !this.checkedWithin(a.checkedAt, APP_CHECK_TIMINGS.freshMs))
          : this.unreachedChecks ? apps.filter((a) => this.unreachedRefs.has(a.ref) || !this.checkedWithin(a.checkedAt, APP_CHECK_TIMINGS.everyMs))
          : apps;
        // No app installed: no request, to a store or anywhere (WISP 1200 § Updates and rollback, "When").
        if (due.length) await this.check(due.length === apps.length ? null : new Set(due.map((a) => a.ref))).catch(() => {});
        else { this.unreachedChecks = 0; this.unreachedRefs.clear(); }
        // A check that could not reach an app's publisher (no network on the device, its host's own trouble) is tried
        // again soon, a little later each time, not a day later: a revocation published meanwhile would wait that long.
        const unreached = due.length ? this.unreachedChecks : 0;
        // Otherwise the next whole check comes a day after the earliest check of the apps this one left out (the reached
        // ones a retry skipped): an outage that ends late does not push their check past the day.
        const left = atStart && !due.length ? [] : apps.filter((a) => !due.includes(a));
        const next = unreached ? Math.min(APP_CHECK_TIMINGS.offlineRetryMs * 2 ** (unreached - 1), APP_CHECK_TIMINGS.unreachedRetryMaxMs)
          : Math.max(0, Math.min(APP_CHECK_TIMINGS.everyMs, ...left.map((a) => a.checkedAt! + APP_CHECK_TIMINGS.everyMs - this.now())));
        if (!this.stopped) this.schedule(next);
      })();
    }, ms);
  }

  private async seedDefaults(): Promise<void> {
    for (const d of this.host.defaults ?? DEFAULT_APP_STORES) {
      if (!isAppKey(d.key) || !isAppFetchUrl(d.url)) continue;
      if (await this.storeRecord(d.key)) continue;
      await this.putStore({ key: d.key, url: d.url, addedAt: this.now(), preloaded: true });
    }
  }

  // ---------- records ----------

  private async installed(): Promise<InstalledApp[]> {
    return wrap((await store(STORES.apps, "readonly")).getAll());
  }
  /**
   * An installed app's record, read once and again after it is written here (the only writer, as for `heldViews`). An
   * app's every storage call, file read and chat frame asks for it. A reference not installed is not kept.
   */
  private app(ref: string): Promise<InstalledApp | undefined> {
    const kept = this.held.get(ref);
    if (kept) return kept;
    const read: Promise<InstalledApp | undefined> = store(STORES.apps, "readonly").then((s) => wrap<InstalledApp | undefined>(s.get(ref)));
    this.held.set(ref, read);
    const drop = () => { if (this.held.get(ref) === read) this.held.delete(ref); };
    read.then((app) => { if (!app) drop(); }, drop);
    return read;
  }
  private async installedOrFail(ref: unknown): Promise<InstalledApp> {
    if (!isAppRef(ref)) fail("bad-ref", "Not an app reference");
    return (await this.app(ref)) ?? fail("not-installed", "This app is not installed");
  }

  /** The built-in list's entry of this reference, if it has one. */
  private builtIn(ref: string): BuiltInApp | undefined {
    return (this.host.builtIns ?? BUILT_IN_APPS).find((app) => builtInRef(app) === ref);
  }
  private async builtInMarks(): Promise<BuiltInAppMarks> {
    return builtInMarks(await wrap((await store(STORES.settings, "readonly")).get(BUILT_IN_APPS_KEY)));
  }
  /** The revocations this profile verified and keeps (`APP_REVOCATIONS_KEY`), as stored: up to 1024 of every app. */
  private keptValue(): Promise<unknown> {
    if (this.keptHeld) return this.keptHeld;
    const read = store(STORES.settings, "readonly").then(async (s) => (await wrap(s.get(APP_REVOCATIONS_KEY))) ?? null);
    this.keptHeld = read;
    read.catch(() => { if (this.keptHeld === read) this.keptHeld = null; });
    return read;
  }
  /**
   * The revocations of this app this profile verified and keeps (`APP_REVOCATIONS_KEY`), installed or not. `kept`: that
   * value read already (the installed list reads it once for every app, not once per app).
   */
  private async keptRevocationsOf(ref: string, kept?: unknown): Promise<SignedAppRevocation[]> {
    return keptRevocations(kept === undefined ? await this.keptValue() : kept, ref, this.checkedRevocations).mine;
  }
  /**
   * Keeps on an installed app's record those of these revocations that stop one of its versions (as `keepStoreRevocations`
   * does). True when it kept one the record did not hold.
   */
  private async keepOnRecord(first: InstalledApp, revoked: readonly SignedAppRevocation[]): Promise<boolean> {
    for (let app: InstalledApp | undefined = first; app; app = await this.app(first.ref)) {
      const next = withRevocations(app, stopping(this.versionsOf(app), revoked));
      if ((next.revocations?.length ?? 0) <= (app.revocations?.length ?? 0)) return false;
      // The store the record has at the write: a pin made meanwhile (Install from a store's listing) is not undone.
      if (await this.putAppIfUnchanged(next, app, "kept")) return true;
    }
    return false;
  }

  /**
   * The built-in apps this profile is offered (WISP 1200 § Built-in apps): shown with the installed ones, with nothing
   * stored and nothing granted. Opening one is an install like any other, from the bundle the build carries.
   */
  async builtIns(): Promise<BuiltInAppOffer[]> {
    const list = this.host.builtIns ?? BUILT_IN_APPS;
    if (!list.length || !this.host.readBuiltIn) return [];
    // Only which are installed, by their keys: asked with the installed list at each of its reads, which reads every
    // record whole already (each with its manifest, a waiting update's and its revocations).
    const [installed, marks] = await Promise.all([store(STORES.apps, "readonly").then((s) => wrap(s.getAllKeys())), this.builtInMarks()]);
    return builtInsDue(list, new Set(installed as string[]), marks).map((app) => ({
      ref: builtInRef(app), publisher: app.publisher, name: app.name, fingerprint: appFingerprint(app.publisher), digest: app.digest, url: app.url,
      title: app.title, tagline: app.tagline,
    }));
  }

  /**
   * The bundle the build carries for a built-in app, checked as a fetched one is, and against its entry: the digest the
   * list pins and the entry's reference. Anything else in that file is not this app, and nothing of it is kept. A read
   * that says why it failed (`AppFetchError`: offline, the host not reached, its status) says so as is, so the screen
   * offers Try again: only an unexplained failure is a build that does not carry the app.
   */
  private async bundled(app: BuiltInApp): Promise<{ bundle: AppBundle; bytes: Uint8Array }> {
    if (!this.host.readBuiltIn) fail("not-carried", "This build does not carry this app");
    let bytes: Uint8Array;
    try { bytes = await this.host.readBuiltIn(app); } catch (error) {
      if (error instanceof AppFetchError) throw error;
      fail("not-carried", "This build does not carry this app");
    }
    if (!(bytes instanceof Uint8Array) || bytes.length > APP_BUNDLE_LIMITS.bundleBytes) fail("not-carried", "This build does not carry this app");
    const read = await readAppBundleAsync(bytes);
    if (!read.ok) refuseBundle(read);
    if (read.bundle.digest !== app.digest || versionOf(read.bundle.manifest, read.bundle.digest).ref !== builtInRef(app)) fail("unlisted", "The app this build carries is not the one it names");
    return { bundle: read.bundle, bytes };
  }
  /** The built-in entry of this reference while the profile is offered it (`builtIns`), else undefined. */
  private async offered(ref: string): Promise<BuiltInApp | undefined> {
    const app = this.builtIn(ref);
    if (!app || !this.host.readBuiltIn) return undefined;
    return builtInsDue([app], (await this.app(ref)) ? new Set([ref]) : new Set(), await this.builtInMarks())[0];
  }

  /**
   * An installed app that may still run (WISP 1200 § Takedowns): a running app whose version its publisher revoked, or
   * a store of the person's removed (unless this run was started with Run anyway), is cut off with `stopped`, whether
   * or not the page stops its frame.
   */
  private async stillRunnable(app: InstalledApp, digest?: unknown): Promise<InstalledApp> {
    const version = this.versionRunning(app, digest);
    // With the ones this profile kept (`APP_REVOCATIONS_KEY`), as Open judges it (`runCheckOf`).
    const run = this.runStatus(version, await this.heldViews(), [...(app.revocations ?? []), ...await this.keptRevocationsOf(app.ref)]);
    if (run.status === "revoked") fail("stopped", "Its publisher revoked this version");
    // Its removal went: a later one is one the person never chose to run past.
    if (run.status === "ok") this.anyway.delete(`${version.ref} ${version.digest}`);
    if (run.status === "removed" && !this.anyway.has(`${version.ref} ${version.digest}`)) fail("stopped", `Removed by ${run.by[0]!.name}: ${run.by[0]!.reason}`);
    return app;
  }

  /**
   * The version a frame runs: the one it names by `digest` (what `entry` gave it), which an update installed since does
   * not change. None named: the installed one. One never started here does not run.
   */
  private versionRunning(app: InstalledApp, digest: unknown): AppVersion {
    if (digest === undefined || digest === app.digest) return app;
    const sequence = typeof digest === "string" ? this.started.get(app.ref)?.get(digest) : undefined;
    if (sequence === undefined) fail("stopped", "This version is not running");
    return { ref: app.ref, sequence, digest: digest as string };
  }

  /** The versions of an app a revocation it keeps may stop: the installed one, the one waiting, one started here before an update (it may still run). */
  private versionsOf(app: InstalledApp): AppVersion[] {
    return [app, ...(app.pending ? [versionOf(app.pending.manifest, app.pending.digest)] : []), ...this.startedBefore(app)];
  }

  /** The versions started here that are not the installed one any more. */
  private startedBefore(app: InstalledApp): AppVersion[] {
    return [...this.started.get(app.ref) ?? []].filter(([digest]) => digest !== app.digest).map(([digest, sequence]) => ({ ref: app.ref, sequence, digest }));
  }

  private async runningOrFail(ref: unknown, digest?: unknown): Promise<InstalledApp> {
    return this.stillRunnable(await this.installedOrFail(ref), digest);
  }

  /**
   * Before a running app's calls the client answers itself (its linked files): refused with `stopped` as its storage is
   * once the version the frame runs (`digest`) is revoked, or removed unless it runs anyway (WISP 1200 § Takedowns).
   */
  async runnable({ ref, digest }: { ref: string; digest?: string }): Promise<void> {
    await this.runningOrFail(ref, digest);
  }

  /**
   * Before an app's frames go to a contact (`appOpen`, `appSend`): refused with `stopped` as its storage is. A reference
   * not installed here (a bot that speaks an app's messages) is not this store's to refuse, unless it ran here and was
   * uninstalled since: the person removed it, so a frame of it still open says nothing more (`not-installed`). `digest`:
   * the version the frame runs (`versionRunning`).
   */
  async chatRunnable({ ref, digest }: { ref: string; digest?: string }): Promise<void> {
    const app = isAppRef(ref) ? await this.app(ref) : undefined;
    if (!app && this.ran.has(ref)) fail("not-installed", "This app is not installed");
    if (app) await this.stillRunnable(app, digest);
  }
  /**
   * Writes an app's record back only while it is still the record `was` (`sameRecord`), read and written in one
   * transaction: an app uninstalled (or installed again) while the update check was reading is not put back, nor is the
   * version it read over an update the person accepted meanwhile. `was` undefined: only while the app has no record.
   * A store removed since the caller read the stores pins nothing: it is judged at the write, as `removeStore` unpins
   * only the records written before it. A revocation the record gained since `was` (`keepStoreRevocations`) is kept:
   * one `app` leaves out on purpose (the check's, of a version gone) was on `was` already. So is what the person's stores
   * revoke of the versions written, as held at the write: a version fetched while a store's index revoked it was not on
   * the record `keepStoreRevocations` read. A store removed since keeps no index: what it revoked of this app is among
   * the ones this profile kept (`APP_REVOCATIONS_KEY`), judged here too. Every revocation of this app the stores hold
   * is kept there at the write.
   * `pinned` is for the update check, the writers that only keep revocations and Install's writes that keep the installed
   * version (its mark of another bundle, its files brought back), which do not set the record's store: one
   * changed since `was` (pinned, moved or unpinned meanwhile) is the one written, with an update waiting only under the
   * rule it was found under (`storedUnder`). "version": the write brings a version found under the store as it was, so
   * the record pinned or moved meanwhile is not written at all.
   * "store": Install's new version or pin, whose store its screen judged against `was`: a store changed since is judged again.
   */
  private async putAppIfUnchanged(app: InstalledApp, was: InstalledApp | undefined, pinned?: "kept" | "version" | "store"): Promise<boolean> {
    const stores = await this.records();
    const tx = await this.writing([STORES.apps, STORES.settings]);
    let put = false;
    const kept = tx.objectStore(STORES.settings).get(APP_REVOCATIONS_KEY);
    const read = tx.objectStore(STORES.apps).get(app.ref);
    read.onsuccess = () => {
      const now = read.result as InstalledApp | undefined;
      if (!sameRecord(now, was)) return;
      if (pinned && now && now.store !== was?.store) {
        if (pinned === "store" || (pinned === "version" && now.store !== undefined)) return;
        app = storedUnder(app, now.store);
      }
      const had = new Set((was?.revocations ?? []).map((r) => canonicalJson(r)));
      app = withRevocations(app, (now?.revocations ?? []).filter((r) => !had.has(canonicalJson(r))));
      const revoked = storesRevoking([...stores.values()].filter((s) => !s.removed), app.ref);
      app = withRevocations(app, stopping(this.versionsOf(app), [...revoked, ...keptRevocations(kept.result, app.ref, this.checkedRevocations).mine]));
      // Those of its other versions are kept with the profile's, as `keepStoreRevocations` does for an app installed when
      // the index was read: one installed after it, the store's next index without them, would install a version revoked.
      keepRevocations(tx.objectStore(STORES.settings), new Map([[app.ref, revoked]]), this.checkedRevocations, this.keptWritten);
      const { store: pin, ...unpinned } = app;
      tx.objectStore(STORES.apps).put(pin !== undefined && stores.get(pin)?.removed ? unpinned : app);
      put = true;
    };
    try { await done(tx); } finally { this.held.delete(app.ref); }
    return put;
  }
  /**
   * The stores' records by key, read once and kept in step by the writes here (the only writer: pages in other tabs
   * share this engine). A record holds its store's whole index, up to 4 MiB, and IndexedDB reads and writes it whole:
   * the Apps page, the update check and an app's every storage call and chat frame ask for them.
   */
  private records(): Promise<Map<string, AddedAppStore>> {
    return this.heldStores ??= store(STORES.appStores, "readonly").then((s) => wrap<AddedAppStore[]>(s.getAll()))
      .then((all) => new Map(all.map((r) => [r.key, r])), (error: unknown) => { this.heldStores = null; throw error; });
  }
  private async storeRecord(key: string): Promise<AddedAppStore | undefined> {
    return (await this.records()).get(key);
  }
  /**
   * A write of the stores' records: what is asked while it runs waits for it, as a read of IndexedDB would; one that fails
   * leaves what was held. With `unless`, it is not written when that holds of the records as the writes before it left them.
   */
  private async writeStores(write: (records: IDBObjectStore, held: Map<string, AddedAppStore>) => IDBRequest, apply: (held: Map<string, AddedAppStore>) => void,
    unless?: (held: Map<string, AddedAppStore>) => boolean): Promise<boolean> {
    const before = this.records();
    const written = before.then(async (held) => {
      if (unless?.(held)) return false;
      await committed(write((await this.writing(STORES.appStores)).objectStore(STORES.appStores), held));
      apply(held);
      this.views = null;
      return true;
    });
    const after = written.then(() => before, () => before);
    this.heldStores = after;
    after.catch(() => { if (this.heldStores === after) this.heldStores = null; });
    return written;
  }
  /** Puts a store's record; with `was`, only over that record (one written meanwhile, a Remove, is not written over). */
  private async putStore(record: AddedAppStore, was?: AddedAppStore): Promise<boolean> {
    const put = await this.writeStores((records) => records.put(record), (held) => held.set(record.key, record),
      was && ((held) => held.get(record.key) !== was));
    await this.keepStoreRevocations(record);
    return put;
  }
  /**
   * Keeps on each installed app the revocations a store's index carries of its versions: a client keeps every
   * revocation it verified (WISP 1200 § Publisher keys), so the store's next index without it, or the store removed,
   * does not let that version run again. Those of an installed app's other versions are kept with the profile's
   * (`APP_REVOCATIONS_KEY`): a version the update check or Install is writing meanwhile is not on the record yet. So are
   * those that stop a version an install screen holds (installed or not): its revocations were read before, and Install
   * judges with the ones kept, so the store removed, or its next index without them, does not let it install.
   */
  private async keepStoreRevocations(record: AddedAppStore): Promise<void> {
    const revoked = record.index?.revoked ?? [];
    if (!revoked.length) return;
    const reread = async (ref: string) => wrap<InstalledApp | undefined>((await store(STORES.apps, "readonly")).get(ref));
    const installed = await this.installed();
    const mine = new Map(installed.map((app) => [app.ref, [...appRevocationsNaming(revoked, app.ref)]] as const).filter(([, r]) => r.length));
    for (const { bundle } of this.staged.values()) {
      const version = versionOf(bundle.manifest, bundle.digest);
      const stops = stopping([version], appRevocationsNaming(revoked, version.ref));
      if (stops.length) mine.set(version.ref, [...(mine.get(version.ref) ?? []), ...stops]);
    }
    if (mine.size) {
      const tx = await this.writing(STORES.settings);
      keepRevocations(tx.objectStore(STORES.settings), mine, this.checkedRevocations, this.keptWritten);
      await done(tx);
    }
    for (const first of installed) {
      // A record changed meanwhile (the update check wrote it) is read again: the revocation is not dropped.
      for (let app: InstalledApp | undefined = first; app; app = await reread(first.ref)) {
        const next = withRevocations(app, stopping(this.versionsOf(app), appRevocationsNaming(revoked, app.ref)));
        // With the store the record has at the write, as `keepOnRecord`.
        if ((next.revocations?.length ?? 0) <= (app.revocations?.length ?? 0) || await this.putAppIfUnchanged(next, app, "kept")) break;
      }
    }
  }
  /** The stores' views, made once and again after a store is written here: an app's every storage call and chat frame checks them. */
  private heldViews(): Promise<AppStoreView[]> {
    return this.views ??= this.stores().then((s) => this.storeViews(s), (error: unknown) => { this.views = null; throw error; });
  }
  /** The stores the person has (a removed default is not one), in the order of their keys, as IndexedDB lists them. */
  private async stores(): Promise<AddedAppStore[]> {
    return [...(await this.records()).values()].filter((s) => !s.removed).sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  private storeViews(stores: AddedAppStore[]): AppStoreView[] {
    return stores.filter((s) => s.index).map((s) => ({ key: s.key, name: s.index!.name, kind: s.index!.kind, removed: s.index!.removed, revoked: s.index!.revoked }));
  }

  /**
   * The stores that list this version of an app: a store vouches for what it lists (WISP 1200 § Publisher identity), the
   * digest of its listing, not every version of the app. `pin`: the store an installed app's updates come from, whose
   * listing may have moved on to a newer version the app has not taken yet; it took that store's listed digest.
   */
  private listedBy(version: { ref: string; digest: string }, stores: AddedAppStore[], pin?: string): AppListedBy[] {
    return stores.filter((s) => listingsOf(s.index, version.ref).some((a) => a.digest === version.digest || s.key === pin))
      .map((s) => ({ key: s.key, name: s.index!.name, kind: s.index!.kind }));
  }

  private runStatus(version: AppVersion, views: AppStoreView[], revocations: readonly SignedAppRevocation[] = []): AppRunStatus {
    const check = checkAppBeforeRun(version, views, revocations);
    if (check.status === "revoked") return { status: "revoked", ...(check.revocation.statement.reason && { reason: check.revocation.statement.reason }) };
    return check;
  }

  // ---------- bundle bytes ----------

  /**
   * Stores a bundle's bytes. A browser that keeps no files fails here: Safari's Private Browsing (and WebKit's in-memory
   * contexts) refuses a Blob in IndexedDB with "Error preparing Blob/File data to be stored in object store". Any such
   * failure is `storage`, with the browser's own words after it for the logs, and leaves no piece behind. Writes of one
   * digest run one after the other (`bundleWrites`): a file store takes a file's pieces only in order.
   */
  private writeBundle(digest: string, bytes: Uint8Array): Promise<BundleFile> {
    this.written.add(digest);
    const writes = this.writes.get(digest) ?? { started: 0, running: 0 };
    this.writes.set(digest, writes);
    writes.started++;
    writes.running++;
    const before = this.bundleWrites.get(digest);
    const write = (before ? before.catch(() => {}).then(() => this.writeBundleBytes(digest, bytes)) : this.writeBundleBytes(digest, bytes))
      .finally(() => {
        if (--writes.running === 0 && this.writes.get(digest) === writes) this.writes.delete(digest);
      });
    this.bundleWrites.set(digest, write);
    const done = () => { if (this.bundleWrites.get(digest) === write) this.bundleWrites.delete(digest); };
    write.then(done, done);
    return write;
  }

  private async writeBundleBytes(digest: string, bytes: Uint8Array): Promise<BundleFile> {
    const id = bundleId(digest);
    const expected = toBase64Url(await sha256Paced(bytes));
    let files: FileBytes | undefined;
    let stored: string | null;
    try {
      await this.sweeping;
      await noteBundles(await this.writing(STORES.settings), (noted) => noted.add(digest));
      files = await fileBytes();
      const size = await files.size(id);
      if (size === bytes.length && (await files.digest(id)) === expected) return { bytes: files.kind, sha256: expected };
      if (size !== null) await files.remove(id);
      // Stopped meanwhile (`writing`): no piece is written into the files "Clear all data" removes, and the ones written go.
      for (let at = 0; at < bytes.length; at += FILE_BYTES_STEP) {
        if (this.stopped) fail("storage", "The apps runtime stopped");
        await files.append(id, at, bytes.subarray(at, at + FILE_BYTES_STEP));
      }
      await files.flush(id);
      await files.close(id);
      stored = await files.digest(id);
    } catch (e) {
      await files?.close(id).catch(() => {});
      await files?.remove(id).catch(() => {});
      const words = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      console.warn("[apps] storage:", words);
      fail("storage", `The app's files could not be stored on this device (${words})`);
    }
    if (stored !== expected) {
      await files.remove(id).catch(() => {});
      fail("storage", "The app's files could not be stored on this device");
    }
    return { bytes: files.kind, sha256: expected };
  }

  private async readBundleBytes(kind: FileBytesKind, digest: string): Promise<Uint8Array | null> {
    const files = await fileBytesOf(kind);
    const id = bundleId(digest);
    const size = files ? await files.size(id) : null;
    if (!files || size === null || size > APP_BUNDLE_LIMITS.bundleBytes) return null;
    const out = new Uint8Array(size);
    for (let at = 0; at < size;) {
      const part = await files.read(id, at, Math.min(FILE_BYTES_STEP, size - at));
      if (!part.length) return null;
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /**
   * Whether an installed version's files are here: a file of its whole length. One cut short (the page, the worker or
   * the app went away while `writeBundle` appended it) or longer is not, so Open, Get its files, the update check and
   * an install of the same version write it again. Its size only, no read: a list asks it of every app.
   */
  private async hasBundle(kind: FileBytesKind, digest: string, manifest: AppManifest): Promise<boolean> {
    const files = await fileBytesOf(kind);
    if (!files) return false;
    let length = this.lengths.get(digest);
    if (length === undefined) this.lengths.set(digest, length = bundleLength(manifest));
    return (await files.size(bundleId(digest))) === length;
  }

  private async removeBundle(kind: FileBytesKind, digest: string): Promise<void> {
    this.verified.delete(digest);
    this.runUsed.delete(digest);
    this.icons.delete(digest);
    this.lengths.delete(digest);
    await (await fileBytesOf(kind))?.remove(bundleId(digest)).catch(() => {});
  }

  /** A bundle's bytes removed unless the app's record (installed again meanwhile) holds that version, or waits for it. */
  private async removeUnusedBundle(ref: string, kind: FileBytesKind, digest: string): Promise<void> {
    const app = await this.app(ref);
    if (app?.digest !== digest && app?.pending?.digest !== digest) await this.removeBundle(kind, digest);
  }

  /**
   * Removes the bundles noted (`APP_BUNDLES_KEY`) that no record names, as its version or the one waiting: what an
   * install, update, accept or uninstall cut short left. One written by this engine is left (its record may be on its
   * way); the next start sees it. The digests the records name are noted too, for the day they stop naming them.
   */
  private async sweepBundles(): Promise<void> {
    const tx = (await openDb()).transaction([STORES.apps, STORES.settings], "readonly");
    const [apps, kept] = await Promise.all([wrap<InstalledApp[]>(tx.objectStore(STORES.apps).getAll()), wrap(tx.objectStore(STORES.settings).get(APP_BUNDLES_KEY))]);
    const named = new Set(apps.flatMap((a) => (a.pending ? [a.digest, a.pending.digest] : [a.digest])));
    // Wherever it may be: where new files go, and where each record's are.
    const kinds = new Set(apps.flatMap((a) => (a.pending ? [a.bytes, a.pending.bytes] : [a.bytes])));
    const current = await fileBytes().catch(() => null);
    if (current) kinds.add(current.kind);
    const gone = new Set<string>();
    for (const digest of bundleDigests(kept)) {
      if (named.has(digest) || this.written.has(digest)) continue;
      for (const kind of kinds) await this.removeBundle(kind, digest);
      gone.add(digest);
    }
    // Stopped meanwhile ("Clear all data" stops the peer before it empties the store): what was read is gone, write nothing.
    if (this.stopped) return;
    await noteBundles(await this.writing(STORES.settings), (noted) => {
      for (const digest of named) noted.add(digest);
      for (const digest of gone) noted.delete(digest);
    });
  }

  /** The installed bundle read back and checked again before it runs (WISP 1200 § Signatures: "again before it runs one"). */
  private async verifiedBundle(app: InstalledApp, running: boolean): Promise<AppBundle> {
    const bundle = await this.bundleRead(app, running);
    if (!bundleFits(app, bundle.manifest)) fail("damaged", "This app's stored files do not match what was installed");
    return bundle;
  }

  private bundleRead(app: InstalledApp, running: boolean): Promise<AppBundle> {
    if (running) this.runUsed.set(app.digest, this.now());
    const kept = this.verified.get(app.digest);
    // Used last, dropped last: a running app's `file` reads keep its bundle, and drop the ones no app has used for a while.
    if (kept) {
      this.verified.delete(app.digest);
      this.verified.set(app.digest, kept);
      this.dropUnusedBundles();
      return Promise.resolve(kept);
    }
    const under = this.verifying.get(app.digest);
    if (under) return under;
    const reading = (async () => {
      const writes = this.writes.get(app.digest)?.started ?? 0;
      const bytes = await this.readBundleBytes(app.bytes, app.digest);
      if (!bytes) fail("needs-files", "This app's files are not on this device yet");
      const read = await readAppBundleAsync(bytes);
      if (!read.ok || read.bundle.digest !== app.digest) {
        // Not what was installed: dropped, so it needs its files (Get its files, the next Open) rather than failing at
        // every Open until an uninstall. Its data is not touched. Never while this engine writes it, or did since the read.
        const now = this.writes.get(app.digest);
        if ((now?.started ?? 0) === writes && !now?.running) {
          await this.removeBundle(app.bytes, app.digest);
          try { this.host.checked?.([]); } catch { /* a page's listener */ }
        }
        fail("damaged", "This app's stored files do not match what was installed");
      }
      this.verified.set(app.digest, read.bundle);
      this.dropUnusedBundles();
      // A copy: the bundle's files are views into its whole bytes, which would stay in memory for as long as the icon.
      this.icons.set(app.digest, read.bundle.files.get(APP_ICON_PATH)?.slice() ?? null);
      return read.bundle;
    })().finally(() => { this.verifying.delete(app.digest); });
    this.verifying.set(app.digest, reading);
    return reading;
  }

  /**
   * The installed bundle's `icon.png`, or null for none, read alone from where it lies in the stored bundle: an icon drawn
   * after a start reads and hashes its own bytes, not the whole bundle (up to 16 MiB, for every row of the Apps page at
   * once). What makes its bytes safe: the stored manifest's bytes must hash to the digest the record holds (where the
   * whole bundle, its signature and its icon were checked at install), and the icon's bytes to the SHA-256 that manifest
   * lists for it. The statement between them is not checked: a wrong length only moves where the icon is read from, and
   * those bytes fail the hash.
   */
  private storedIcon(app: InstalledApp): Promise<Uint8Array | null> {
    const under = this.iconReads.get(app.digest);
    if (under) return under;
    const reading = (async () => {
      const files = await fileBytesOf(app.bytes);
      const id = bundleId(app.digest);
      const size = files ? await files.size(id) : null;
      if (!files || size === null) fail("needs-files", "This app's files are not on this device yet");
      const damaged: () => never = () => fail("damaged", "This app's stored files do not match what was installed");
      const first = await files.read(id, 0, Math.min(size, PEEK_FIRST_BYTES));
      const end = peekManifestEnd(first);
      if (end === null || end + 4 > size) damaged();
      const head = end + 4 <= first.length ? first : await readStored(files, id, 0, end + 4) ?? damaged();
      const manifestBytes = head.subarray(APP_BUNDLE_MAGIC.length + 4, end);
      if (appDigest(manifestBytes) !== app.digest) damaged();
      const manifest = JSON.parse(utf8Decode(manifestBytes)) as AppManifest;
      let at = end + 4 + new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(end);
      // The files follow the statement in the manifest's order.
      let listed: AppManifest["files"][number] | undefined;
      for (const f of manifest.files) {
        if (f.path === APP_ICON_PATH) { listed = f; break; }
        at += f.size;
      }
      let icon: Uint8Array | null = null;
      if (listed) {
        icon = at + listed.size <= size ? await readStored(files, id, at, listed.size) : null;
        if (!icon || toBase64Url(await sha256Paced(icon)) !== listed.sha256) damaged();
      }
      this.icons.set(app.digest, icon);
      return icon;
    })().finally(() => { this.iconReads.delete(app.digest); });
    this.iconReads.set(app.digest, reading);
    return reading;
  }

  /**
   * Apps running at once do not push each other's bundle out, which every `file` read would then read and check again
   * whole; one closed (or only drawn as an icon) goes once two newer ones are kept, at the next bundle read or hit. A
   * use ahead of the clock (set back since) is no recent use: its bundle would stay until the clock caught up.
   */
  private dropUnusedBundles(): void {
    for (const digest of this.verified.keys()) {
      if (this.verified.size <= BUNDLES_KEPT.min) break;
      if (this.checkedWithin(this.runUsed.get(digest), BUNDLES_KEPT.ms)) continue;
      this.verified.delete(digest);
      this.runUsed.delete(digest);
    }
  }

  // ---------- network ----------

  private fetchBundle(url: string): Promise<{ bundle: AppBundle; bytes: Uint8Array }> {
    const running = this.bundleReads.get(url);
    if (running) return running;
    const read = (async () => {
      const bytes = await this.host.fetch(url, { maxBytes: APP_BUNDLE_LIMITS.bundleBytes });
      const read = await readAppBundleAsync(bytes);
      if (!read.ok) refuseBundle(read);
      return { bundle: read.bundle, bytes };
    })().finally(() => { this.bundleReads.delete(url); });
    this.bundleReads.set(url, read);
    return read;
  }

  /**
   * The manifest at the start of the bundle at `url`, unchecked (`peekAppManifest`): its first `PEEK_FIRST_BYTES`, and
   * only for a longer manifest a second read from the start to exactly its end (from the start: one file's bytes, even
   * when it changed between the two).
   */
  private async peekAt(url: string): Promise<ReturnType<typeof peekAppManifest>> {
    const first = await this.host.fetch(url, { maxBytes: PEEK_FIRST_BYTES, peek: true });
    const end = peekManifestEnd(first);
    if (end === null || end <= first.length || first.length < PEEK_FIRST_BYTES) return peekAppManifest(first);
    return peekAppManifest(await this.host.fetch(url, { maxBytes: end, peek: true }));
  }

  /**
   * Reads the index at `url`. With the index held for this store, bytes equal to it (by digest) are the held index: its
   * signature and every revocation in it were checked when it was read, so only its expiry is taken again; the same for
   * `behind`, the index this URL served at its last read when it was not taken (`behindReads`). Any other
   * index is read with a pause every few ms (the engine shares the page's thread, and an index holds up to 4096
   * listings and 4096 revocations, each of these a signature check), and a revocation checked in an earlier read, of
   * this store or another, a preview included, is not checked again.
   */
  private async readStoreAt(url: string, heldKey?: string, held?: Pick<AddedAppStore, "index" | "digest">, behind?: { index: AppStoreIndex; digest: string }, unneeded?: AbortSignal): Promise<AppStoreRead> {
    // Read side by side; the first of the two that fails stops the other, whose bytes nobody would use. `unneeded`
    // stops both (a copy read beside a store's own URL, which turned out to hold the index).
    const stop = new AbortController();
    if (unneeded?.aborted) stop.abort();
    unneeded?.addEventListener("abort", () => { stop.abort(); }, { once: true });
    const read = (at: string, maxBytes: number) => this.host.fetch(at, { maxBytes, revalidate: true, signal: stop.signal }).catch((error: unknown) => { stop.abort(); throw error; });
    const [indexBytes, sigBytes] = await Promise.all([
      read(url, APP_FETCH_LIMITS.storeIndexBytes),
      read(besideUrl(url, "ghostly-store.sig"), APP_FETCH_LIMITS.sigBytes),
    ]);
    // The index held, or the one this URL served last time it was behind (`behindReads`): checked whole then.
    const known = held?.index && held.digest !== undefined ? [{ index: held.index, digest: held.digest }, ...(behind ? [behind] : [])] : [];
    // Or the one it served last time it was refused (`refusedIndexes`).
    const refusedAt = held ? `${heldKey ?? ""} ${url}` : undefined;
    let digest: string | undefined;
    if (known.length || refusedAt !== undefined) {
      digest = toBase64Url(await sha256Paced(indexBytes));
      const same = known.find((k) => k.digest === digest);
      if (same) return { ok: true, store: { index: same.index, digest, expired: same.index.expires < this.nowS() } };
      const refused = refusedAt !== undefined ? this.refusedIndexes.get(refusedAt) : undefined;
      if (refused?.digest === digest && refused.sig === toBase64Url(sigBytes)) {
        const { read } = refused;
        if (read.reason !== "expires-too-far" || read.signed!.index.expires > this.nowS() + APP_STORE_LIMITS.expiresAheadS) return read;
      }
    }
    const steps = readAppStoreSteps(indexBytes, sigBytes, this.nowS(), heldKey, this.checkedRevocations);
    const pause = pacer(REVOCATIONS_SLICE_MS);
    for (;;) {
      const step = steps.next();
      if (step.done) {
        if (refusedAt !== undefined) this.keepRefusedIndex(refusedAt, digest!, sigBytes, step.value);
        return step.value;
      }
      await pause();
    }
  }

  /** `refusedIndexes`: keeps a refused read of `at`, or drops what was kept there when the read was taken. */
  private keepRefusedIndex(at: string, digest: string, sigBytes: Uint8Array, read: AppStoreRead): void {
    this.refusedIndexes.delete(at);
    if (read.ok) return;
    this.refusedIndexes.set(at, { digest, sig: toBase64Url(sigBytes), read });
    if (this.refusedIndexes.size > REFUSED_READS_KEPT) this.refusedIndexes.delete(this.refusedIndexes.keys().next().value!);
  }

  /**
   * The revocations its publisher signed, read beside each URL (`ghostly-revoke.json`); none there is not an error.
   * `read` holds the files already read, which are skipped, and gets the ones read now. Null when no file answered now.
   * `reach`, when given, learns whether a host answered (a file, or none there; a file at a commit says nothing new and
   * is not an answer) and whether a read failed for a reason that may pass (offline, the host not reached or too slow, its own trouble). `former`: the app's earlier places
   * (`formerSources`), whose files at a commit are taken as they answered before (`pinnedRevocations`), not asked again
   * and not counted in `reach`: they say nothing of whether its publisher's hosts answer now.
   */
  private async readRevocations(ref: string, urls: string[], read = new Set<string>(), reach?: RevocationsReach, former?: ReadonlySet<string>): Promise<SignedAppRevocation[] | null> {
    let out: SignedAppRevocation[] | null = null;
    for (const url of new Set(urls.filter(isAppFetchUrl).map((u) => besideUrl(u, "ghostly-revoke.json")))) {
      if (read.has(url)) continue;
      read.add(url);
      const held = former?.has(url) ? this.pinnedRevocations.get(`${url} ${ref}`) : undefined;
      if (held) {
        if (held.revocations) (out ??= []).push(...held.revocations);
        continue;
      }
      try {
        const file = await this.readRevocationsFile(ref, await this.fetchRevocationsOnce(url));
        if (file) (out ??= []).push(...file);
        if (reach && !isPinnedAppUrl(url)) reach.answered = true;
        this.keepPinned(url, ref, file);
      } catch (error) {
        // Not published there (an answer), or not reachable now.
        if (reach) { if (passing(error)) reach.failed = true; else if (!isPinnedAppUrl(url)) reach.answered = true; }
        if (error instanceof AppFetchError && !passing(error)) this.keepPinned(url, ref, null);
      }
    }
    return out;
  }

  /** What a `ghostly-revoke.json` at a commit answered for `ref`, kept while it fits (`pinnedRevocations`). */
  private keepPinned(url: string, ref: string, revocations: SignedAppRevocation[] | null): void {
    const key = `${url} ${ref}`;
    if (!isPinnedAppUrl(url) || this.pinnedRevocations.has(key) || this.pinnedRevocations.size >= PINNED_REVOCATIONS_KEPT.max) return;
    const bytes = revocations?.length ? canonicalJsonBytes(revocations as unknown as JsonValue).length : 0;
    if (this.pinnedRevocationBytes + bytes > PINNED_REVOCATIONS_KEPT.bytes) return;
    this.pinnedRevocations.set(key, { revocations, bytes });
    this.pinnedRevocationBytes += bytes;
  }

  /** A `ghostly-revoke.json` downloaded, once per update check for the same URL (`revocationReads`). */
  private fetchRevocationsOnce(url: string): Promise<Uint8Array> {
    const reads = this.revocationReads;
    const held = reads?.get(url);
    if (held) return held.read;
    const read = this.host.fetch(url, { maxBytes: APP_FETCH_LIMITS.revocationsBytes, revalidate: true });
    if (reads) {
      const entry = { bytes: 0, read };
      reads.set(url, entry);
      read.then((bytes) => {
        if (reads.get(url) !== entry) return;
        entry.bytes = bytes.length;
        let all = 0;
        for (const file of reads.values()) all += file.bytes;
        for (const [old, file] of reads) {
          if (reads.size <= 1 || all <= REVOCATION_FILES_KEPT.bytes) break;
          reads.delete(old);
          all -= file.bytes;
        }
      }, () => {});
    }
    return read;
  }

  /**
   * `readAppRevocations` (one entry that does not verify refuses the file, null here), with a pause every few ms: the
   * engine shares the page's thread, and each entry is a signature check. Of the file, the revocations of `ref`. The
   * same bytes are not checked again: their list for `ref` is kept while it fits, and their verdict longer, so a file
   * read again is only parsed, with no signature checked.
   */
  private async readRevocationsFile(ref: string, bytes: Uint8Array): Promise<SignedAppRevocation[] | null> {
    const id = await this.revocationsFileId(bytes);
    const verdict = this.revocationVerdicts.get(id);
    if (verdict === false) return null;
    const key = `${id} ${ref}`;
    this.revocationFilesRead?.add(key);
    const known = this.revocationFiles.get(key);
    if (known !== undefined) {
      this.revocationFiles.delete(key);
      this.revocationFiles.set(key, known);
      return known.revocations;
    }
    const split = await this.splitRevocationsOnce(id, bytes, verdict);
    if (!split) return null;
    const out = split.get(ref) ?? [];
    this.revocationFiles.set(key, { revocations: out, bytes: out.length ? canonicalJsonBytes(out as unknown as JsonValue).length : 0 });
    let held = 0;
    for (const file of this.revocationFiles.values()) held += file.bytes;
    for (const [old, file] of this.revocationFiles) {
      const tooLarge = held > REVOCATION_FILES_KEPT.bytes;
      if (this.revocationFiles.size <= REVOCATION_FILES_KEPT.max && !tooLarge) break;
      if (!tooLarge && (this.revocationFilesRead?.has(old) || this.revocationFilesChecked.has(old))) continue;
      this.revocationFiles.delete(old);
      held -= file.bytes;
    }
    return out;
  }

  /** The SHA-256 of a `ghostly-revoke.json`'s bytes, hashed once for the same bytes (`revocationIds`). */
  private revocationsFileId(bytes: Uint8Array): Promise<string> {
    const ids = this.revocationIds;
    const held = ids.get(bytes);
    if (held) return held;
    const id = sha256Paced(bytes).then((digest) => toBase64Url(digest));
    ids.set(bytes, id);
    id.catch(() => { if (ids.get(bytes) === id) ids.delete(bytes); });
    return id;
  }

  /** `splitRevocations`, read once per update check for the same bytes (`revocationSplits`). */
  private splitRevocationsOnce(id: string, bytes: Uint8Array, verdict: boolean | undefined): Promise<Map<string, SignedAppRevocation[]> | null> {
    const splits = this.revocationSplits;
    const held = splits?.get(id);
    if (held) return held.split;
    const split = this.splitRevocations(id, bytes, verdict);
    if (splits) {
      splits.set(id, { bytes: bytes.length, split });
      let all = 0;
      for (const file of splits.values()) all += file.bytes;
      for (const [old, file] of splits) {
        if (splits.size <= 1 || all <= REVOCATION_FILES_KEPT.bytes) break;
        splits.delete(old);
        all -= file.bytes;
      }
    }
    return split;
  }

  /**
   * The revocations of a `ghostly-revoke.json`, by app; null when one entry does not verify. Each entry is found
   * (`appRevocationsFileEntries`: nothing parsed, past 4096 or one too large refuses the file) and read in its own
   * step. A file whose bytes verified before (`verdict`) is canonical by its digest: each entry parsed with no canonical
   * check, and its shape taken alone. An entry verified before, in this file or another (`checkedRevocations`), is not
   * checked again.
   */
  private async splitRevocations(id: string, bytes: Uint8Array, verdict: boolean | undefined): Promise<Map<string, SignedAppRevocation[]> | null> {
    let out: Map<string, SignedAppRevocation[]> | null = new Map();
    const pause = pacer(REVOCATIONS_SLICE_MS);
    const entries = appRevocationsFileEntries(bytes);
    for (let next = entries.next(); ; next = entries.next()) {
      if (next.done) { if (next.value) out = null; break; }
      await pause();
      const read = verdict ? { ok: true as const, value: JSON.parse(utf8Decode(next.value)) as JsonValue } : readCanonicalJson(next.value);
      const one = !read.ok ? read : verdict ? readAppRevocationShape(read.value) : readAppRevocation(read.value, this.checkedRevocations);
      if (!one.ok) { out = null; break; }
      const app = one.revocation.statement.app;
      const list = out.get(app);
      if (list) list.push(one.revocation); else out.set(app, [one.revocation]);
    }
    this.revocationVerdicts.delete(id);
    this.revocationVerdicts.set(id, out !== null);
    if (this.revocationVerdicts.size > REVOCATION_VERDICTS_KEPT) this.revocationVerdicts.delete(this.revocationVerdicts.keys().next().value!);
    return out;
  }

  // ---------- stores ----------

  /**
   * The name of each index's lists as held here (`AppStoreSummary.lists`): an index is never changed in place (one read
   * again, or with a newer one's takedowns, is a new object), so the same object holds the same lists. Not its digest:
   * the takedowns of a newer index refused for its `expires` change the lists under the same digest (`withTakedowns`).
   */
  private readonly listsNames = new WeakMap<AppStoreIndex, string>();

  private listsName(index: AppStoreIndex): string {
    let name = this.listsNames.get(index);
    if (name === undefined) this.listsNames.set(index, name = crypto.randomUUID());
    return name;
  }

  /** `held`: `listStores`' answer, whose lists are named, and left out when they are the ones the page named. */
  private summary(s: AddedAppStore, held?: ReadonlySet<string>): AppStoreSummary {
    const index = s.index;
    const lists = held && index && this.listsName(index);
    const listsHeld = lists !== undefined && !!held?.has(lists);
    return {
      key: s.key, fingerprint: appFingerprint(s.key), url: s.url, preloaded: !!s.preloaded,
      ...(index && { name: index.name, kind: index.kind, sequence: index.sequence, expires: index.expires, ...(index.description !== undefined && { description: index.description }) }),
      expired: !!index && index.expires < this.nowS(),
      ...(s.fetchedAt !== undefined && { fetchedAt: s.fetchedAt }),
      apps: listsHeld ? [] : index?.apps ?? [],
      removed: listsHeld ? [] : index?.removed ?? [],
      ...(!listsHeld && index?.revoked.length && { revoked: index.revoked }),
      ...(lists !== undefined && { lists }),
      ...(listsHeld && { listsHeld: true as const }),
      ...(s.equivocation && { equivocation: { sequence: s.equivocation.sequence, at: s.equivocation.at } }),
      ...(s.problem && { problem: s.problem }),
      ...(s.problemStatus !== undefined && { problemStatus: s.problemStatus }),
    };
  }

  /**
   * `held`: the `lists` the asking page holds. A store whose lists are still those is answered without them
   * (`listsHeld`): in Ghostly Browser every answer crosses a port as JSON, and 4 stores of 4,096 listings and 4,096
   * removals each made 7.6 MB (~44 ms) to write and read again at each read of the Apps page, though most find nothing
   * changed; 1.6 KB now.
   */
  async listStores(params?: { held?: unknown } | null): Promise<AppStoreSummary[]> {
    const held = params?.held;
    const names = new Set(Array.isArray(held) ? held.filter((name) => typeof name === "string") : []);
    return (await this.stores()).sort((a, b) => a.addedAt - b.addedAt).map((s) => this.summary(s, names));
  }

  private storeUrl(url: unknown): string {
    const at = (typeof url === "string" && appPasteUrl(url, "ghostly-store.json")) || notReadable(url, "Stores are read only from raw.githubusercontent.com, or from cdn.jsdelivr.net at a commit, over HTTPS");
    refusePrivateLink(url);
    return at;
  }

  private keepPreviewed(previewed: Apps["previewed"]): void {
    if (this.previewedSweep) clearTimeout(this.previewedSweep);
    this.previewedSweep = previewed ? setTimeout(() => this.keepPreviewed(null), STAGED.ms) : null;
    this.previewed = previewed;
  }

  /**
   * Reads a store at a URL for the person to see before adding it. Nothing is added: the checked index waits in memory
   * for `addStore`. Only another index under the held one's sequence is kept, on the held store (its proof).
   */
  async previewStore({ url }: { url: string }): Promise<AppStorePreview> {
    const at = this.storeUrl(url);
    this.keepPreviewed(null);
    const read = await this.readStoreAt(at);
    if (!read.ok) fail(read.reason, "This is not a store Ghostly can read");
    const { index, digest } = read.store;
    this.keepPreviewed({ url: at, index, digest, at: this.now() });
    const held = await this.storeRecord(index.key);
    // Another index signed under the held one's sequence is the store showing people different lists (WISP 1200 §
    // Stores): kept on the held store, as a read of it would, wherever the copy was found.
    const other = !!held && !held.removed && !!held.index
      && appStoreDecision({ key: held.key, sequence: held.index.sequence, digest: held.digest ?? "" }, { key: index.key, sequence: index.sequence, digest }) === "equivocation";
    if (other && held.equivocation?.digest !== digest) await this.putStore(this.withIndex(held, index, digest));
    // A store removed takes back no index older than the last one taken from it (`addStore`): Add is not offered for it.
    const seen = held?.removed && held.seen && appStoreDecision({ key: held.key, ...held.seen }, { key: index.key, sequence: index.sequence, digest });
    // What Add says the store lists is what the Apps page will show of it (`appsListed`): not a version its index revokes.
    return {
      url: at, key: index.key, fingerprint: appFingerprint(index.key), name: index.name, kind: index.kind, sequence: index.sequence,
      expires: index.expires, expired: read.store.expired, apps: appsListed(index.apps, index.revoked).length, ...(index.description !== undefined && { description: index.description }),
      ...(held && !held.removed && { held: held.index ? { sequence: held.index.sequence, ...(other && { equivocation: true as const }) } : {} }),
      ...((seen === "rollback" || seen === "equivocation") && { refused: seen }),
    };
  }

  /**
   * Adds a store the person chose: read at its URL and pinned to its key (`key`, when given, is the key the person saw,
   * and another one is refused). A store already added under that key keeps the URL it is read from and takes only a newer
   * index: a copy of its signed index at another URL, the same one or an older one, never moves it there (it would be
   * read only there from then on, frozen). A newer one's URL is read too while the store's own URL is behind it (a URL at
   * a commit always is), so that URL's later indexes still arrive. The same index is nothing to do, and an older one is
   * refused with the held store left as it was: a copy the person chose is not a read of the store, so it marks no problem
   * on it. The index the preview just read at that URL, under that key, is taken as it is (only its expiry again), not
   * downloaded again.
   */
  async addStore({ url, key }: { url: string; key?: string }): Promise<AppStoreSummary> {
    if (key !== undefined && !isAppKey(key)) fail("store-key", "Not a store key");
    const at = this.storeUrl(url);
    const kept = this.previewed;
    this.keepPreviewed(null);
    const read: AppStoreRead = kept && kept.url === at && (key === undefined || key === kept.index.key) && this.now() - kept.at <= STAGED.ms
      ? { ok: true, store: { index: kept.index, digest: kept.digest, expired: kept.index.expires < this.nowS() } }
      : await this.readStoreAt(at, key);
    if (!read.ok) fail(read.reason, "This is not a store Ghostly can read");
    const { index, digest } = read.store;
    const held = await this.storeRecord(index.key);
    // A store removed and added back: an index older than the last one taken from it (or another under its sequence) is
    // refused, so the takedowns the person has seen since still hold.
    const seen = held?.removed && held.seen && appStoreDecision({ key: held.key, ...held.seen }, { key: index.key, sequence: index.sequence, digest });
    if (seen === "rollback" || seen === "equivocation") fail(seen, `This store's index is older than the one you had (sequence ${held!.seen!.sequence})`);
    if (held && !held.removed && held.index) {
      const decision = appStoreDecision({ key: held.key, sequence: held.index.sequence, digest: held.digest ?? "" }, { key: index.key, sequence: index.sequence, digest });
      if (decision === "same") return this.summary(held);
      if (decision === "rollback") fail("rollback", `This store's index is older than the one you have (sequence ${held.index.sequence})`);
    }
    let record: AddedAppStore;
    if (held && !held.removed) {
      // A newer index taken from a copy elsewhere: that copy is read too while the store's own URL is behind it.
      const { copyUrl: _c, ...own } = held;
      record = at === held.url ? own : { ...own, copyUrl: at };
    } else record = { key: index.key, url: at, addedAt: this.now(), ...(held?.preloaded && { preloaded: true as const }) };
    await this.putStore(this.withIndex(record, index, digest));
    return this.summary((await this.storeRecord(index.key))!);
  }

  /** The update rule for indexes (WISP 1200 § Stores): a lower `sequence` or the same one with other bytes is refused, the held one kept. */
  private withIndex(record: AddedAppStore, index: AppStoreIndex, digest: string): AddedAppStore {
    const held = record.index ? { key: record.key, sequence: record.index.sequence, digest: record.digest ?? "" } : null;
    const decision = appStoreDecision(held, { key: index.key, sequence: index.sequence, digest });
    const { problem: _problem, problemStatus: _status, ...rest } = record;
    switch (decision) {
      case "new": case "update": { const { equivocation: _e, ...clean } = rest; return { ...clean, index, digest, fetchedAt: this.now() }; }
      case "same": return { ...rest, fetchedAt: this.now() };
      case "rollback": return { ...rest, problem: "rollback" };
      case "equivocation": {
        // The same other index read again keeps its mark, and when it was first seen: the record is not written again.
        const was = rest.equivocation;
        const equivocation = was?.sequence === index.sequence && was.digest === digest ? was : { sequence: index.sequence, digest, at: this.now() };
        return { ...rest, equivocation, problem: "equivocation" };
      }
      default: return { ...rest, problem: "store-key" };
    }
  }

  async removeStore({ key }: { key: string }): Promise<void> {
    const held = await this.storeRecord(key);
    if (!held) return;
    this.behindReads.delete(key);
    for (const missed of this.listingMisses.keys()) if (missed.startsWith(`${key} `)) this.listingMisses.delete(missed);
    for (const at of this.refusedIndexes.keys()) if (at.startsWith(`${key} `)) this.refusedIndexes.delete(at);
    // Its index's revocations stay with the apps they stop (an index held from before they were kept at each read).
    await this.keepStoreRevocations(held);
    // What it last took is judged at the write: a newer index a read or Add took meanwhile is the one an add-back may not
    // go below, not the one read before (`addStore`).
    const seenOf = (r: AddedAppStore) => (r.index ? { sequence: r.index.sequence, digest: r.digest ?? "" } : r.seen);
    let removed!: AddedAppStore;
    await this.writeStores((records, now) => {
      const last = now.get(key) ?? held;
      const seen = [seenOf(last), seenOf(held)].reduce((a, b) => (!a || (b && b.sequence > a.sequence) ? b : a));
      removed = { key: last.key, url: last.url, addedAt: last.addedAt, ...(last.preloaded && { preloaded: true as const }), removed: true, ...(seen && { seen }) };
      return records.put(removed);
    }, (now) => now.set(key, removed));
    // The person no longer takes this store's curation: an app installed from it updates from its sources and the other
    // stores again (WISP 1200 § Updates and rollback), so its security fixes still arrive. A newer version waiting stays:
    // a valid newer version is one under that rule too.
    for (const app of await this.installed()) if (app.store === key) await this.unpinApp(app.ref, key);
  }
  /**
   * Unpins an app from a store removed, read and written in one transaction: the record as it is now, not one read
   * before (an uninstall, or the update check's write, meanwhile is not undone). Gone, or pinned elsewhere: nothing.
   */
  private async unpinApp(ref: string, key: string): Promise<void> {
    const tx = await this.writing(STORES.apps);
    const read = tx.objectStore(STORES.apps).get(ref);
    read.onsuccess = () => {
      const now = read.result as InstalledApp | undefined;
      if (now?.store !== key) return;
      const { store: _s, ...unpinned } = now;
      tx.objectStore(STORES.apps).put(unpinned);
    };
    try { await done(tx); } finally { this.held.delete(ref); }
  }

  /** Reads one store again, or every store (the person opened the Apps page, or the update check). */
  async refreshStores({ key }: { key?: string } = {}): Promise<AppStoreSummary[]> {
    const stores = (await this.stores()).filter((s) => key === undefined || s.key === key);
    if (key !== undefined && !stores.length) fail("no-store", "No such store");
    return this.readStores(stores);
  }

  /** `refreshStores` of these stores. */
  private async readStores(stores: AddedAppStore[]): Promise<AppStoreSummary[]> {
    // Read a few at a time (each waits on its host), then taken one by one in the stores' order, as each read ends:
    // the same writes, in the same order, as when each store was read only after the one before.
    const reads = pooled(stores, STORE_READ_PARALLEL, (s) => this.readStore(s));
    const out: AppStoreSummary[] = [];
    for (const [i, s] of stores.entries()) {
      const { read, copy, unreached } = await reads[i]!;
      if (unreached) this.unreachedStores.add(s.key);
      else this.unreachedStores.delete(s.key);
      // Removed meanwhile: not put back.
      const now = await this.storeRecord(s.key);
      if (!now || now.removed) continue;
      // Judged against the record held now: an index taken meanwhile (Add, at another URL) is not replaced by an older one.
      const { problemStatus: _status, ...unread } = now;
      let next: AddedAppStore = read.ok ? this.withIndex(now, read.store.index, read.store.digest)
        : { ...unread, problem: read.reason, ...("status" in read && read.status !== undefined && { problemStatus: read.status }) };
      // A newer index refused for its `expires` alone: what it removes and revokes is taken all the same (`withTakedowns`).
      const early = !read.ok && "signed" in read ? read.signed : undefined;
      if (early && next.index && appStoreDecision({ key: next.key, sequence: next.index.sequence, digest: next.digest ?? "" }, { key: early.index.key, sequence: early.index.sequence, digest: early.digest }) === "update") {
        next = { ...next, index: withTakedowns(next.index, early.index) };
      }
      const fromCopy = copy?.ok ? this.withIndex(now, copy.store.index, copy.store.digest) : null;
      if (next.copyUrl !== undefined && !next.problem) {
        // Its own URL holds the index held, or a newer one: the copy is not read any more.
        const { copyUrl: _c, ...own } = next;
        next = own;
      } else if (fromCopy && fromCopy.problem !== "rollback" && next.problem !== "equivocation") next = fromCopy;
      // Nothing to keep but when it was read: held here, not written (the whole index would be written with it).
      const unchanged = now === s && next.index === s.index && next.digest === s.digest && next.problem === s.problem && next.equivocation === s.equivocation
        && next.problemStatus === s.problemStatus && next.copyUrl === s.copyUrl;
      // Only over the record judged: one written since (a Remove, an Add) is not written over with what was read before it.
      let kept: boolean;
      if (unchanged) {
        const held = await this.records();
        kept = held.get(s.key) === now;
        if (kept) held.set(s.key, next);
      } else kept = await this.putStore(next, now);
      if (kept) out.push(this.summary(next));
      else {
        const since = await this.storeRecord(s.key);
        if (since && !since.removed) out.push(this.summary(since));
      }
    }
    return out;
  }

  /**
   * One store's reads for `refreshStores`; never throws. Its own URL, and the copy its index was taken from (`copyUrl`)
   * when the own URL is behind it (or not answering). That copy is read beside the own URL when that URL was behind at
   * its last read (`behindReads`: one at a commit stays so), and stopped when it turns out not to be; otherwise only
   * once the own URL showed it.
   */
  private async readStore(s: AddedAppStore): Promise<{ read: AppStoreRead | { ok: false; reason: string; status?: number }; copy: AppStoreRead | null; unreached: boolean }> {
    const last = this.behindReads.get(s.key);
    const lastBehind = last?.url === s.url ? last : undefined;
    const unneeded = new AbortController();
    const readCopy = (at: string) => this.readStoreAt(at, s.key, s, undefined, unneeded.signal).catch((): null => null);
    const early = s.copyUrl !== undefined && lastBehind ? readCopy(s.copyUrl) : null;
    let read: AppStoreRead | { ok: false; reason: string; status?: number };
    let failed = false;
    try {
      read = await this.readStoreAt(s.url, s.key, s, lastBehind);
    } catch (error) {
      failed = passing(error);
      read = error instanceof AppFetchError ? { ok: false, reason: error.code, ...(error.status !== undefined && { status: error.status }) } : { ok: false, reason: "network" };
    }
    // Its own URL behind the copy of its index the person took (or not answering): that copy's read is used.
    const behind = !read.ok || !!this.withIndex(s, read.store.index, read.store.digest).problem;
    if (read.ok && behind) this.behindReads.set(s.key, { url: s.url, index: read.store.index, digest: read.store.digest });
    else this.behindReads.delete(s.key);
    if (!behind) unneeded.abort();
    const copy = behind && s.copyUrl !== undefined ? await (early ?? readCopy(s.copyUrl)) : null;
    return { read, copy, unreached: failed && !copy?.ok };
  }

  // ---------- install ----------

  /**
   * Fetches an app and checks it, for the install screen: from a pasted URL, a store's listing (its URLs in order) or a
   * chat card's pointer. A card's `sequence` and digest must hold: the same app, and that version or a newer one. A
   * store's listing must hold exactly: the version it lists, by digest, so a URL that already holds a newer version the
   * store has not reviewed is skipped for the next one (`unlisted` when none holds it). Nothing is stored: the checked
   * bundle waits in memory for `install`.
   */
  async preview(source: AppSource): Promise<AppPreview> {
    let urls: string[];
    let expect: { ref: string; sequence?: number; digest?: string; exact?: true } | null = null;
    let fromStore: string | undefined;
    if ("builtIn" in source) {
      if (!isAppRef(source.builtIn)) fail("bad-ref", "Not an app reference");
      const app = (await this.offered(source.builtIn)) ?? fail("not-offered", "This app does not come with Ghostly here");
      const { bundle, bytes } = await this.bundled(app);
      // From its public URL, not from the build: what a card sent to a contact names, and where its revocations are read.
      return this.stage(bundle, bytes, app.url, undefined, true);
    }
    if ("url" in source) {
      urls = [(typeof source.url === "string" && appPasteUrl(source.url, "app.ghostlyapp")) || notReadable(source.url, "Apps are read only from raw.githubusercontent.com, or from cdn.jsdelivr.net at a commit, over HTTPS")];
      refusePrivateLink(source.url);
    } else if ("store" in source) {
      const s = await this.storeRecord(source.store);
      const listing = s && !s.removed ? listingsOf(s.index, source.ref)[0] : undefined;
      if (!listing) fail("not-listed", "This store does not list this app");
      urls = listingUrls(listing.urls);
      expect ={ ref: listing.ref, sequence: listing.sequence, digest: listing.digest, exact: true };
      fromStore = s!.key;
    } else if ("card" in source && source.card) {
      const { ref, url, sequence, digest } = source.card;
      if (!isAppRef(ref)) fail("bad-ref", "Not an app reference");
      // A card's URL is on the list or refused (WISP 1200 § Apps sent in a chat): no request goes anywhere else.
      if (!isAppFetchUrl(url)) fail("host", "A card's app is read only from raw.githubusercontent.com, or from cdn.jsdelivr.net at a commit");
      // A contact's card of the very version this build carries, of a built-in app offered here: no request at all.
      const carried = typeof digest === "string" ? await this.offered(ref) : undefined;
      if (carried && carried.digest === digest) {
        const held = await this.bundled(carried).catch(() => null);
        if (held) return this.stage(held.bundle, held.bytes, carried.url, undefined, true);
      }
      urls = [url];
      expect = { ref, ...(typeof sequence === "number" && { sequence }), ...(typeof digest === "string" && { digest }) };
    } else fail("bad-source", "No app to fetch");
    if (!urls.length) fail("host", "This listing has no URL Ghostly reads from");

    // The install screen opened again on the version it showed (a listing, a card naming its digest): the bundle read and
    // checked from that URL within `STAGED.ms` is taken as it is, and only its revocations are read again.
    // None read: a URL's passing trouble (its host down, a rate limit, too slow) is what is said, not a later URL's 404 or
    // refusal, so the screen offers Try again, which may read that URL.
    const judge = (version: AppVersion) => {
      if (!expect) return;
      if (version.ref !== expect.ref) fail("other-app", "The URL holds another app");
      if (expect.sequence !== undefined && version.sequence < expect.sequence) fail("rollback", "The URL holds an older version than the one named");
      // Another build under the number named: not installed and not kept, so not `equivocation` (Install's clash with an
      // installed version). A listing's is a version its store does not list; a card's, another copy than it named.
      if (expect.exact && version.digest !== expect.digest) fail("unlisted", "The URL holds a version the store does not list");
      if (expect.sequence === version.sequence && expect.digest !== undefined && expect.digest !== version.digest) fail("other-copy", "The URL holds another copy of the version named");
    };
    let last: unknown = null;
    for (const url of urls) {
      try {
        const kept = expect?.digest !== undefined ? this.staged.get(stagedKey(expect.digest, url, fromStore)) : undefined;
        const fresh = kept && this.checkedWithin(kept.at, STAGED.ms);
        // A URL that may have moved on (not at a commit), a listing's or a card's, is peeked first, as the update check
        // does: one holding another app, an older version or another build than named is not downloaded whole (up to
        // 16 MiB) only to be refused, at each open of the install screen or Try again. One at a commit never changes:
        // what it held when refused whole is judged again instead (`pinnedHolds`).
        const held = fresh || !expect ? undefined : isPinnedAppUrl(url) ? this.pinnedHolds.get(url) : await this.peekAt(url);
        if (held) judge(held);
        const { bundle, bytes } = fresh ? kept : await this.fetchBundle(url);
        const version = versionOf(bundle.manifest, bundle.digest);
        try { judge(version); } catch (error) { if (isPinnedAppUrl(url)) this.holdPinned(url, version); throw error; }
        return this.stage(bundle, bytes, url, fromStore, false, urls);
      } catch (error) { if (!passing(last) || passing(error)) last = error; }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /**
   * Drops the staged bundles past `STAGED.ms` (or staged while the clock ran ahead), and comes back when the oldest left
   * is due: within `STAGED.ms`, as every one left was staged less than that ago.
   */
  private sweepStaged(): void {
    this.sweep = null;
    for (const [key, s] of this.staged) if (!this.checkedWithin(s.at, STAGED.ms)) this.staged.delete(key);
    const oldest = this.staged.values().next().value;
    if (oldest) this.sweep = setTimeout(() => this.sweepStaged(), STAGED.ms - (this.now() - oldest.at));
  }

  /**
   * The publisher's revocations of `version`'s app read beside `urls`. Each is kept, as the update check keeps the ones it
   * reads (a copy of a version it stops, elsewhere, is refused too), and on the installed app those that stop one of its
   * versions: a place the installed app never named may be the only one serving them. The ones kept before are judged
   * with them, whatever URL this one came from.
   */
  private async readStopping(version: AppVersion, urls: string[]): Promise<SignedAppRevocation[]> {
    const read = (await this.readRevocations(version.ref, urls)) ?? [];
    await this.keepStopping(version, read, true);
    return read;
  }
  /**
   * Keeps those of these verified revocations that stop `version` (every one, `all`: its publisher's, read beside its
   * places), with the profile's and on the installed app (those that stop one of its versions).
   */
  private async keepStopping(version: AppVersion, revocations: readonly SignedAppRevocation[], all = false): Promise<void> {
    const stops = all ? revocations : stopping([version], revocations);
    if (stops.length) {
      const tx = await this.writing(STORES.settings);
      keepRevocations(tx.objectStore(STORES.settings), new Map([[version.ref, stops]]), this.checkedRevocations, this.keptWritten);
      await done(tx);
      // On the installed app too, when they stop a version of it: what runs it and Update judge with its record.
      const installed = await this.app(version.ref);
      // A version of it that runs is stopped from here on, as after an update check: the pages are told, to close its frame.
      if (installed && await this.keepOnRecord(installed, stops)) {
        try { this.host.checked?.([]); } catch { /* a page's listener */ }
      }
    }
  }

  private async stage(bundle: AppBundle, bytes: Uint8Array, from: string, fromStore?: string, carried = false, listed: readonly string[] = []): Promise<AppPreview> {
    const { manifest, digest } = bundle;
    const version = versionOf(manifest, digest);
    // A fetched version is checked against its publisher's revocations before Install, as the update check does: beside
    // the URL it came from, beside the other URLs its store's listing names (`listed`: a commit's copy, fetched first, is
    // not where the publisher revokes later) and beside each source it names (beside a pinned commit, the file is that
    // commit's). A version this build carries makes no request here: `install` reads them. Over an installed version,
    // beside every place it and the earlier ones came from too: a version naming only other URLs does not take the reads
    // away from there.
    const read = carried ? [] : await this.readStopping(version, [from, ...listed, ...(manifest.sources ?? []), ...revocationUrlsOf(await this.app(version.ref))]);
    const revocations = [...await this.keptRevocationsOf(version.ref), ...read];
    const [installed, stores] = await Promise.all([this.app(version.ref), this.stores()]);
    // What a store's index revokes of it is kept too (the person is shown it revoked): the store removed, or its next index
    // without it, does not let this version install, as `keepStoreRevocations` does for an installed app.
    await this.keepStopping(version, storesRevoking(stores, version.ref));
    // What Install will answer: a clash with the update waiting is one too.
    const decision = installDecision(installed, version);
    const install = decision === "other-app" ? "new" : decision;
    const asks = install === "new" ? [...manifest.permissions] : install === "update" ? manifest.permissions.filter((p) => !installed!.permissions.includes(p)) : [];
    for (const [d, s] of this.staged) if (!this.checkedWithin(s.at, STAGED.ms)) this.staged.delete(d);
    const stage = stagedKey(digest, from, fromStore);
    this.staged.delete(stage);
    while (this.staged.size >= STAGED.max) this.staged.delete(this.staged.keys().next().value!);
    const pin = leftStore(installed, install, fromStore);
    this.staged.set(stage, { bundle, bytes, from, ...(fromStore !== undefined && { store: fromStore }), revocations, asks, ...(pin !== undefined && { leaves: pin }), at: this.now(), ...(carried && { carried: true as const }) });
    if (!this.sweep) this.sweepStaged();

    const listedBy = this.listedBy(version, stores);
    const leftName = pin !== undefined ? stores.find((s) => s.key === pin)?.index?.name : undefined;
    return {
      digest, ref: version.ref, publisher: manifest.publisher, fingerprint: appFingerprint(manifest.publisher), manifest, from,
      icon: bundle.files.get("icon.png")?.slice() ?? null,
      install, asks,
      run: this.runStatus(version, this.storeViews(stores), [...(installed?.revocations ?? []), ...revocations]),
      listedBy, unknownPublisher: !listedBy.some((s) => s.kind === "curated"),
      ...(pin !== undefined && { leavesStore: { key: pin,...(leftName !== undefined && { name: leftName }), ...(fromStore !== undefined && { to: fromStore }) } }),
      ...(carried && { carried: true as const }),
      stage,
    };
  }

  /**
   * Installs the bundle `preview` fetched, once the person pressed Install: `grant` must hold every permission it asks
   * for (WISP 1200 § Permissions: none is granted by a store or a contact). A revoked or removed version is not
   * installed; neither is a rollback, nor another bundle under an installed `sequence` (marked on the app). `asks` is
   * what the person's screen listed (`AppPreview.asks`; the last screen of this bundle when not given): what this install
   * adds to the record it writes over must be among it, else the screen is shown again first. `stage` is the screen's
   * (`AppPreview.stage`): it installs from that screen's source and store; without it, only while one source of the
   * bundle waits.
   */
  async install({ stage, digest, grant, asks }: { stage?: string; digest: string; grant: string[]; asks?: string[] }): Promise<InstalledAppView> {
    const live = [...this.staged].filter(([key, s]) => s.bundle.digest === digest && (stage === undefined || key === stage) && this.checkedWithin(s.at, STAGED.ms));
    if (live.length > 1) fail("screens", "This app was fetched from more than one place; install it from its screen");
    const [key, staged] = live[0] ?? [stage ?? ""];
    if (!staged) { this.staged.delete(key); fail("expired", "Fetch the app again"); }
    const { bundle, bytes, from, store: fromStore } = staged;
    const { manifest } = bundle;
    if (!Array.isArray(grant) || !manifest.permissions.every((p) => grant.includes(p))) fail("permissions", "Every permission the app asks for must be granted");
    const shown: readonly string[] = asks ?? staged.asks;
    if (!Array.isArray(shown)) fail("permissions", "The permissions shown must be a list");
    const version = versionOf(manifest, digest);
    // A version this build carries was opened with no request: its publisher's revocations are read now, at its public
    // URL and its sources, as for a fetched one. None answering (offline) installs it; the update check reads them later.
    const revocations = staged.carried ? [...staged.revocations, ...await this.readStopping(version, [from, ...(manifest.sources ?? []), ...revocationUrlsOf(await this.app(version.ref))])] : staged.revocations;
    // The files written here: left only while a record names them (a version refused after all keeps none).
    let wrote: BundleFile | undefined;
    try {
      // Written only over the record read (as the update check and Accept do): one changed while the files were written
      // (the check installed a newer version, an update accepted, another tab) is read and judged again. One gone meanwhile
      // was uninstalled (another tab, the Apps page while a card's Install was busy): it is not put back as new, with its
      // data gone, as Accept does.
      let read = false;
      for (;;) {
        const [installed, stores, kept] = await Promise.all([this.app(version.ref), this.stores(), this.keptRevocationsOf(version.ref)]);
        if (read && !installed) fail("not-installed", "This app is not installed");
        read = installed !== undefined;
        // The ones kept now too: an uninstall since the preview left the app's there.
        const known = [...kept, ...revocations];
        const run = this.runStatus(version, this.storeViews(stores), [...(installed?.revocations ?? []), ...known]);
        if (run.status === "revoked") fail("revoked", "Its publisher revoked this version");
        if (run.status === "removed") fail("removed", `Removed by ${run.by[0]!.name}: ${run.by[0]!.reason}`);
        const decision = installDecision(installed, version);
        if (decision === "rollback") fail("rollback", "A newer version of this app is installed");
        if (decision === "equivocation") {
          // The mark keeps the store the record has at the write: a pin made meanwhile is not undone.
          if (!(await this.putAppIfUnchanged({ ...installed!, equivocation: { sequence: version.sequence, digest, at: this.now() } }, installed, "kept"))) continue;
          fail("equivocation", `Two different versions ${version.sequence} exist. Ghostly kept the one you have.`);
        }
        // It grants only what the screen showed, worked out against the record read now: one opened before the app was
        // uninstalled, or before the check installed a version that dropped a permission, is shown again first.
        const added = installed ? addedAppPermissions(installed.permissions, manifest.permissions) : [...manifest.permissions];
        if (added.some((p) => !shown.includes(p))) fail("permissions-changed", `This install now asks for ${added.join(", ")}; look at it again`);
        // Nor does it end a store's hold on the app's updates the screen did not name: one pinned since (the same version
        // taken again from a store's listing in another tab) is shown again first, now saying so.
        const leaves = leftStore(installed, decision, fromStore);
        if (leaves !== undefined && leaves !== staged.leaves) fail("store-changed", "This install now ends a store's hold on the app's updates; look at it again");
        if (decision === "same" && installed) {
          // A restored profile's app that needs its files gets them back. The same version from a store's listing pins its
          // updates to that store (one by URL or card leaves the record as it is).
          const files = await this.hasBundle(installed.bytes, digest, installed.manifest) ? null : (wrote = await this.writeBundle(digest, bytes));
          const pin = fromStore !== undefined && installed.store !== fromStore;
          if (files || pin) {
            const { pending, ...rest } = installed;
            // Files only (by URL or card): with the store the record has at the write, as the mark above. A pin: one
            // pinned, moved or unpinned while the files were written is judged again, as a new version's is.
            if (!(await this.putAppIfUnchanged({ ...(pin ? rest : installed), ...files, ...(pin && { store: fromStore }) }, installed, pin ? "store" : "kept"))) continue;
            // A newer version found under the other rule does not wait any more.
            if (pin && pending) await this.removeBundle(pending.bytes, pending.digest);
          }
          this.staged.delete(key);
          return { ...await this.view((await this.app(version.ref))!, stores), granted: [] };
        }
        const files = wrote = await this.writeBundle(digest, bytes);
        // A store's index read while the files were written that revokes or removes it: judged again from the top.
        // One of a store removed meanwhile is among the ones kept.
        if (this.runStatus(version, await this.heldViews(), [...(installed?.revocations ?? []), ...known, ...await this.keptRevocationsOf(version.ref)]).status !== "ok") continue;
        // Installed from a store's listing: its updates come from that store from now on; from a URL or a card: from anywhere.
        // It starts with the revocations read for the preview and the ones kept (of other versions: a later one may name one).
        // A store pinned, moved or unpinned while the files were written: the record is read and judged again, as above.
        const next = withRevocations(this.versionRecord(installed, bundle, files, from, fromStore), known);
        if (!(await this.putAppIfUnchanged(next, installed, "store"))) continue;
        // The person installed a built-in app they had removed (from a store, a link or a card): it is theirs again.
        if (!installed && this.builtIn(version.ref)) await this.keepBuiltIn(version.ref);
        if (installed && installed.digest !== digest) await this.removeBundle(installed.bytes, installed.digest);
        if (installed?.pending && next.pending?.digest !== installed.pending.digest && installed.pending.digest !== digest) await this.removeBundle(installed.pending.bytes, installed.pending.digest);
        this.staged.delete(key);
        return { ...await this.view(next, stores), granted: added as AppPermission[] };
      }
    } catch (error) {
      if (wrote) await this.removeUnusedBundle(version.ref, wrote.bytes, digest);
      throw error;
    }
  }

  /**
   * The record of a version installed now, keeping what the app had (its revocations, a newer version waiting). `store`
   * is the store its updates come from (`InstalledApp.store`); a newer version waiting is kept only while that is
   * unchanged, since it was found under the other rule.
   */
  private versionRecord(installed: InstalledApp | undefined, bundle: AppBundle, files: Pick<InstalledApp, "bytes" | "sha256">, from: string, store: string | undefined): InstalledApp {
    const { manifest, digest } = bundle;
    const now = this.now();
    // Where the version it replaces came from stays where its publisher's revocations are read.
    const formerSources = formerSourcesOf(installed);
    const kept = installed?.pending && installed.pending.sequence > manifest.sequence && installed.store === store ? installed.pending : undefined;
    // What it adds is worked out again against this version: the person is shown, and grants, only what is new to it.
    // Adding nothing any more, it waits for no one: the next check installs it as any update that adds nothing.
    const added = kept && addedAppPermissions(manifest.permissions, kept.manifest.permissions) as AppPermission[];
    const keepPending = kept && added?.length ? { ...kept, added } : undefined;
    return {
      ref: appRef(manifest.publisher, manifest.name), publisher: manifest.publisher, name: manifest.name,
      sequence: manifest.sequence, digest, permissions: [...manifest.permissions], manifest, bytes: files.bytes,
      ...(files.sha256 !== undefined && { sha256: files.sha256 }), from,
      ...(formerSources && { formerSources }),
      ...(store !== undefined && { store }),
      installedAt: installed?.installedAt ?? now, updatedAt: now,
      ...(installed?.revocations?.length && { revocations: installed.revocations }),
      // A mark at a number this version passed is over: what was installed then is not any more.
      ...(installed?.equivocation && installed.equivocation.sequence >= manifest.sequence && { equivocation: installed.equivocation }),
      ...(keepPending && { pending: keepPending }),
      ...(installed?.checkedAt !== undefined && { checkedAt: installed.checkedAt }),
    };
  }

  /**
   * The person accepted the permissions a waiting update adds: it is installed now. `sequence` and `added` are the
   * waiting update its screen listed (`InstalledAppView.pending`): another one waiting now (the check found a newer one
   * after the screen was drawn), or one that adds more than `added`, is refused with `permissions-changed`.
   */
  async acceptUpdate({ ref, sequence, added: shown }: { ref: string; sequence?: number; added?: readonly string[] }): Promise<InstalledAppView> {
    if (shown !== undefined && !Array.isArray(shown)) fail("permissions", "The permissions shown must be a list");
    const installed = await this.installedOrFail(ref);
    // The update its screen listed is the version installed now (Update pressed in another tab first): it is done.
    if (!installed.pending && sequence !== undefined && installed.sequence === sequence) return { ...await this.view(installed, await this.stores()), granted: [] };
    const pending = installed.pending ?? fail("no-update", "No update waits for this app");
    if (sequence !== undefined && pending.sequence !== sequence) fail("permissions-changed", `Another update waits now, which adds ${pending.added.length ? pending.added.join(", ") : "no permission"}; look at it again`);
    const bytes = await this.readBundleBytes(pending.bytes, pending.digest);
    const read = bytes ? await readAppBundleAsync(bytes) : null;
    if (!read?.ok || read.bundle.digest !== pending.digest) {
      const { pending: _p, ...rest } = installed;
      // Only over the record read above, as below: a newer version the check installed meanwhile stays.
      if (!(await this.putAppIfUnchanged(rest, installed))) return this.acceptedOver(ref, pending.digest);
      fail("needs-files", "The update's files are gone; it is fetched again at the next check");
    }
    const stores = await this.stores();
    // An app installed from a store takes only what that store lists now: an update it no longer lists is not installed
    // (the next check looks at what the store lists instead). It goes now, as the check drops it, once the store's list
    // was read: kept, its Update was offered and refused the same way at every press until that check.
    if (installed.store !== undefined && this.pinnedListing(installed, stores)?.digest !== pending.digest) {
      if (stores.find((s) => s.key === installed.store)?.index) {
        const { pending: _p, ...rest } = installed;
        if (await this.putAppIfUnchanged(rest, installed)) await this.removeBundle(pending.bytes, pending.digest);
      }
      fail("unlisted", "The store no longer lists this update");
    }
    // Its publisher's revocations beside where it waits, the sources it names, the URLs its store's listing names and
    // every place the installed version and the earlier ones came from are read now, as Install reads a carried version's:
    // one revoked there since the check found it is not installed, and a version naming only other URLs does not take the
    // reads away from there.
    const version = versionOf(read.bundle.manifest, pending.digest);
    const beside = await this.readStopping(version, [...revocationUrlsOf(installed), ...(this.pinnedListing(installed, stores)?.urls ?? [])]);
    // With the ones this profile kept too (`APP_REVOCATIONS_KEY`): an install screen that showed it revoked kept them.
    const run = this.runStatus(version, this.storeViews(stores), [...(installed.revocations ?? []), ...beside, ...await this.keptRevocationsOf(ref)]);
    // Refused for good: it goes now, as the check drops it (the store's revocations that stop it kept, as there). Kept,
    // its Update was offered and refused the same way at every press until that check.
    if (run.status !== "ok") {
      const stops = stopping([version], storesRevoking(stores, version.ref));
      await this.keepStopping(version, stops);
      // Read again: what was kept on the record changed it. One changed otherwise meanwhile is left as it is.
      const now = await this.app(ref);
      if (now?.pending?.digest === pending.digest) {
        const { pending: _p, ...rest } = now;
        if (await this.putAppIfUnchanged(rest, now)) await this.removeUnusedBundle(ref, pending.bytes, pending.digest);
      }
    }
    if (run.status === "revoked") fail("revoked", "Its publisher revoked this version");
    if (run.status === "removed") fail("removed", `Removed by ${run.by[0]!.name}: ${run.by[0]!.reason}`);
    const plan = planAppUpdate(installed, { ...versionOf(read.bundle.manifest, pending.digest), permissions: read.bundle.manifest.permissions });
    if (plan.action === "refuse") fail(plan.decision, "This update can no longer be installed");
    // It grants only what the person was shown: an update that now adds other permissions is shown again first.
    const added = plan.action === "ask" ? plan.added : [];
    if (added.length !== pending.added.length || added.some((p) => !pending.added.includes(p as AppPermission))) {
      if (!(await this.putAppIfUnchanged({ ...installed, pending: { ...pending, added: added as AppPermission[] } }, installed))) return this.acceptedOver(ref, pending.digest);
      fail("permissions-changed", `This update now adds ${added.length ? added.join(", ") : "no permission"}; look at it again`);
    }
    if (shown && added.some((p) => !shown.includes(p))) fail("permissions-changed", `This update now adds ${added.join(", ")}; look at it again`);
    const { pending: _p, ...without } = installed;
    // What those reads found of the version it replaces, still open in a frame, is kept too: that frame is cut off now.
    const record = this.versionRecord(without, read.bundle, pending, pending.from, installed.store);
    const next = withRevocations(record, stopping(this.versionsOf(record), beside));
    // Only over the record read above: an app uninstalled meanwhile (another tab, Uninstall while Update was busy) is
    // not put back on the new version with its data gone, and one changed meanwhile is left as it is.
    if (!(await this.putAppIfUnchanged(next, installed))) return this.acceptedOver(ref, pending.digest);
    await this.removeBundle(installed.bytes, installed.digest);
    return { ...await this.view(next, stores), granted: added as AppPermission[] };
  }
  /**
   * Accept's answer when the app's record changed while it read: uninstalled, this update installed (by another tab:
   * this call granted nothing), or another version.
   */
  private async acceptedOver(ref: string, digest: string): Promise<InstalledAppView> {
    const now = await this.app(ref);
    if (!now) fail("not-installed", "This app is not installed");
    if (now.digest === digest) return { ...await this.view(now, await this.stores()), granted: [] };
    fail("no-update", "This update can no longer be installed");
  }

  // ---------- updates ----------

  /** An app's listing in the store its updates come from (`InstalledApp.store`), while that store is the person's. */
  private pinnedListing(app: InstalledApp, stores: AddedAppStore[]): AppListing | undefined {
    return app.store === undefined ? undefined : listingsOf(stores.find((s) => s.key === app.store)?.index, app.ref)[0];
  }

  /**
   * The update check (WISP 1200 § Updates and rollback): only with an app installed; every store read again, then each
   * app's newer versions looked for in the stores' listings and its manifest's `sources` (for an app installed from a
   * store, only in that store's listing, at the digest it lists), and its publisher's revocations read beside its
   * sources. An update that keeps or drops permissions installs by itself; one that adds
   * some waits for the person. One check at a time.
   */
  checkUpdates(): Promise<AppCheckResult[]> {
    return this.check(null);
  }

  /** `checkUpdates`, of every app or only of `refs` (`schedule`). A whole check asked while one of only some runs waits for it, then runs. */
  private check(refs: Set<string> | null): Promise<AppCheckResult[]> {
    if (this.checking && this.checkingSome && !refs) return this.checking.catch(() => {}).then(() => this.check(null));
    if (this.checking) return this.checking;
    this.checkingSome = refs !== null;
    this.checking = this.checkNow(refs).then((checked) => {
      // No app installed: nothing was read, and nothing told (each Apps page visit asks for a check, and every page
      // would read its installed apps again for nothing).
      if (!checked) return [];
      // A version found removed or revoked stops where it runs: the pages hear of every check, the scheduled one too.
      // The stores only when one was read: a check of link-only apps leaves every page's stores as they were.
      try { this.host.checked?.(checked.results, checked.stores); } catch { /* a page's listener */ }
      return checked.results;
    }).finally(() => { this.checking = null; });
    return this.checking;
  }

  /**
   * The check's results, and whether any store was read again, or null when no app is installed (nothing read). Of only
   * `refs`: only the stores those apps' updates come from are read again, and what the other apps' checks keep is kept.
   */
  private async checkNow(refs: Set<string> | null = null): Promise<{ results: AppCheckResult[]; stores: boolean } | null> {
    const installed = await this.installed();
    const apps = refs ? installed.filter((a) => refs.has(a.ref)) : installed;
    if (!apps.length) {
      this.unreachedChecks = 0;
      this.unreachedRefs.clear();
      return null;
    }
    const toRead = (await this.stores()).filter((s) => !refs || apps.some((a) => a.store === s.key));
    await this.readStores(toRead);
    const stores = await this.stores();
    // A store not reached (the host's own trouble) may have removed an app or carry a revocation: no app is checked.
    const storesUnreached = stores.some((s) => this.unreachedStores.has(s.key));
    // A few apps at a time: each waits on its publisher's files (and its sources' peeks), so one after the other a
    // check took the app count times the round trip. The results stay in the installed order. An app whose check fails
    // (its record cannot be written) is left out, as one uninstalled meanwhile is: a throw would end the check
    // while the other workers still run, and the next check would start beside them.
    this.revocationSplits = new Map();
    this.revocationReads = new Map();
    const read = new Set<string>();
    this.listingsRead = read;
    const filesRead = new Set<string>();
    this.revocationFilesRead = filesRead;
    try {
      const out = (await Promise.all(pooled(apps, APP_CHECK_PARALLEL, (app) => this.checkApp(app, stores, storesUnreached).catch(() => null)))).filter((r) => r !== null);
      if (refs) for (const file of filesRead) this.revocationFilesChecked.add(file);
      else this.revocationFilesChecked = filesRead;
      this.unreachedRefs = new Set(out.filter((r) => r.unreached).map((r) => r.app.ref));
      this.unreachedChecks = this.unreachedRefs.size ? this.unreachedChecks + 1 : 0;
      if (!refs) for (const missed of this.listingMisses.keys()) if (!read.has(missed)) this.listingMisses.delete(missed);
      // A file at a commit no installed app's places name any more (uninstalled, or past its kept earlier places) goes.
      const named = new Set([...installed, ...out.map((r) => r.app)].flatMap((a) => revocationUrlsOf(a).filter(isAppFetchUrl).map((u) => `${besideUrl(u, "ghostly-revoke.json")} ${a.ref}`)));
      for (const [key, held] of this.pinnedRevocations) {
        if (named.has(key)) continue;
        this.pinnedRevocations.delete(key);
        this.pinnedRevocationBytes -= held.bytes;
      }
      // Each one judged with the revocations this profile kept as they are now, read once for every app (up to 1024 of
      // every app: once per app, a check read them again for each one).
      const kept = out.length ? await this.keptValue() : null;
      const results = await Promise.all(out.map(async ({ app, outcome }) => ({ ref: app.ref, outcome, run: await this.runCheckOf(app, stores, kept) })));
      return { results, stores: toRead.length > 0 };
    } finally {
      this.revocationSplits = null;
      this.revocationReads = null;
      this.listingsRead = null;
      this.revocationFilesRead = null;
    }
  }

  /**
   * One app's part of the update check (`checkNow`): its record as written; null when it is not installed any more.
   * `unreached` when none of its publisher's files answered, every read failing for a reason that may pass, when a
   * store could not be read (`storesUnreached`), or when an update that installs by itself was held because one of them
   * failed so.
   */
  private async checkApp(listed: InstalledApp, stores: AddedAppStore[], storesUnreached = false): Promise<{ app: InstalledApp; outcome: AppCheckOutcome; unreached?: true } | null> {
    if (!(await this.hasBundle(listed.bytes, listed.digest, listed.manifest))) await this.filesFetch(listed.ref, false).catch(() => {});
    const first = await this.app(listed.ref);
    if (!first) return null;
    // The record as stored when this check last read or wrote it: what it writes back must still be there.
    let stored = first;
    let app = first;
    let outcome: AppCheckOutcome = "none";
    let wrote: { bytes: FileBytesKind; digest: string } | undefined;
    // A waiting update this check drops or replaces: its files go once the record without it is written, not before
    // (accepted meanwhile, it is the version installed and runs from them).
    const dropped: { bytes: FileBytesKind; digest: string }[] = [];
    // A store the person removed pins nothing any more (as `removeStore` does).
    if (app.store !== undefined && !stores.some((s) => s.key === app.store)) { const { store: _s, ...unpinned } = app; app = unpinned; }
    // A waiting update its store no longer lists goes, so the version the store lists now is looked at instead.
    if (app.store !== undefined && app.pending && stores.find((s) => s.key === app.store)?.index && this.pinnedListing(app, stores)?.digest !== app.pending.digest) {
      dropped.push(app.pending);
      const { pending: _p, ...rest } = app;
      app = rest;
    }
    // One that adds nothing any more (kept so by an earlier version, beside a version installed meanwhile) waits for no
    // one: it goes, so it is found again and installed as any update that adds nothing.
    if (app.pending && !app.pending.added.length) {
      dropped.push(app.pending);
      const { pending: _p, ...rest } = app;
      app = rest;
    }
    const highest = Math.max(app.sequence, app.pending?.sequence ?? 0);
    const known = new Set([app.digest, ...(app.pending ? [app.pending.digest] : [])]);
    // Stores first (they name the version), then the publisher's own sources. An app installed from a store looks only
    // in that store's listing and takes only the digest it lists: a newer version at the publisher's sources, or at a
    // listing URL that moved on (a repository's HEAD), waits until the store lists it.
    const pinned = app.store;
    // `peek`: a listing's URL, peeked before it is read whole; `miss`: where a peek that shows nothing to take is kept;
    // `holds`: what a source's peek showed it holds; `sequence`: the number its listing or its peek names.
    const candidates = new Map<string, { sequence: number; digest?: string; peek?: true; miss?: [string, string]; holds?: AppVersion }>();
    const newer = (v: { ref: string; sequence: number; digest: string }) => v.ref === app.ref && (v.sequence > highest || (v.sequence >= app.sequence && !known.has(v.digest)));
    // A listed version a store of the person's revokes or removed in its index is not peeked when the app is pinned to
    // that store: only the listed digest could be taken, so the peek would only show it to be refused below, at every
    // check (one request per URL). One under a number held still is: it marks the app. An app installed by link takes
    // whatever newer version the URL holds, which may be past the one listed (a HEAD that moved on): it is still peeked.
    const views = this.storeViews(stores);
    for (const s of stores) {
      if (pinned !== undefined && s.key !== pinned) continue;
      const listing = listingsOf(s.index, app.ref)[0];
      if (!listing || !newer(listing)) continue;
      const numberHeld = listing.sequence === app.sequence || listing.sequence === app.pending?.sequence;
      if (pinned !== undefined && !numberHeld && this.runStatus(listing, views).status !== "ok") continue;
      // What the miss was judged against: the pin decides whether only the listed digest is taken, and the versions held
      // what is newer. Either changed (the store removed, the app installed again by link or at another version), the
      // URL is peeked again.
      const seen = `${s.digest} ${listing.digest} ${pinned ?? ""} ${app.digest} ${app.pending?.digest ?? ""}`;
      for (const url of listingUrls(listing.urls)) {
        const missed = `${s.key} ${app.ref} ${url}`;
        if (candidates.has(url)) continue;
        if (s.digest !== undefined && this.listingMissed(missed, seen, url)) { this.listingsRead?.add(missed); continue; }
        candidates.set(url, { sequence: listing.sequence, ...(pinned !== undefined && { digest: listing.digest }), peek: true, ...(s.digest !== undefined && { miss: [missed, seen] as [string, string] }) });
      }
    }
    if (pinned === undefined) {
      for (const url of (app.manifest.sources ?? []).filter(isAppFetchUrl)) {
        if (candidates.has(url)) continue;
        try {
          const peek = await this.peekAt(url);
          if (peek && newer(peek)) candidates.set(url, { sequence: peek.sequence, holds: peek });
        } catch { /* this source does not answer now */ }
      }
    }
    // The publisher's revocations are read before a candidate is taken: a version revoked before this check is not installed.
    const revokeRead = new Set<string>();
    const reach: RevocationsReach = { answered: false, failed: false };
    let updateHeld = false;
    // Judged with the record's and those read in this check; the record takes only those that stop one of its versions.
    // For one installed from a store, beside every URL that store's listing names too, as Install read them.
    let before = await this.readRevocations(app.ref, [...revocationUrlsOf(app), ...(this.pinnedListing(app, stores)?.urls ?? [])], revokeRead, reach, new Set(formerOf(app)));
    const held = () => [...(app.revocations ?? []), ...(before ?? [])];
    // The ones this profile kept (`APP_REVOCATIONS_KEY`) judge too: one that dropped a waiting update stops it from
    // being taken again, once the record keeps it no more and its store's next index does not carry it.
    const kept = await this.keptRevocationsOf(app.ref);
    const judge = (version: AppVersion) => this.runStatus(version, this.storeViews(stores), [...held(), ...kept]);
    // A waiting update its publisher revoked, or a store of the person's removed, goes too: Accept would refuse it.
    if (app.pending && judge(versionOf(app.pending.manifest, app.pending.digest)).status !== "ok") {
      const waiting = versionOf(app.pending.manifest, app.pending.digest);
      const stops = stopping([waiting], [...held(), ...storesRevoking(stores, waiting.ref)]);
      if (stops.length) {
        const tx = await this.writing(STORES.settings);
        keepRevocations(tx.objectStore(STORES.settings), new Map([[app.ref, stops]]), this.checkedRevocations, this.keptWritten);
        await done(tx);
      }
      dropped.push(app.pending);
      const { pending: _p, ...rest } = app;
      app = rest;
    }
    // The newest first, whichever store or source names it (then in the order found): the next is tried only when it
    // cannot be taken.
    for (const [url, want] of [...candidates].sort(([, a], [, b]) => b.sequence - a.sequence)) {
      // A listing's URL is peeked first, as a source is: one that does not hold what may be taken (a listing that names
      // a version its URLs do not hold, a raw HEAD that moved on) is not read whole, nor peeked again while the store's
      // index lists the same (`listingMisses`: for an hour, unless it is pinned to a commit).
      let holds = want.holds;
      if (want.peek) {
        let peek: ReturnType<typeof peekAppManifest>;
        try { peek = await this.peekAt(url); } catch { continue; }
        if (!peek || !newer(peek) || (want.digest !== undefined && peek.digest !== want.digest)) {
          if (want.miss) this.missListing(...want.miss);
          continue;
        }
        holds = peek;
      }
      // A version a store of the person's removed, or its publisher revoked, is not taken: known from the peek, so it is
      // not read whole at every check to be refused again. One under a number held is still read: it marks the app.
      const twin = holds && (holds.sequence === app.sequence || holds.sequence === app.pending?.sequence);
      if (holds && !twin && judge(holds).status !== "ok") continue;
      // Nor one under the update still waiting (a mirror behind the publisher's link): it would be refused once read.
      if (holds && !twin && app.pending && holds.sequence < app.pending.sequence) continue;
      // Unless the app is marked for that very one already (a mark is only taken from a bundle read whole and checked,
      // and the peek's digest is the SHA-256 of the manifest it read): nothing new is learned, and the mark keeps its `at`.
      if (holds && twin && app.equivocation?.sequence === holds.sequence && app.equivocation.digest === holds.digest) { outcome = "equivocation"; continue; }
      // A URL whose whole read was refused for this very peek is not downloaded again (up to 16 MiB at every Apps page
      // visit); a read that brought no bundle (the host down) is tried again at the next check.
      if (holds && this.readRefused(url, holds.digest, !!twin)) continue;
      let fetched: { bundle: AppBundle; bytes: Uint8Array };
      try { fetched = await this.fetchBundle(url); } catch (error) {
        if (holds) this.refuseFailedRead(url, holds.digest, error);
        continue;
      }
      const { bundle, bytes } = fetched;
      const version = versionOf(bundle.manifest, bundle.digest);
      // A whole read that brought another bundle than its peek showed (a host answering the peek's range and the whole
      // read apart), and is not taken, is not downloaded again for that peek for an hour: the peek alone would have it
      // read whole at every check.
      const apart = holds !== undefined && holds.digest !== version.digest;
      const skip = () => { if (apart) this.refuseRead(url, holds!.digest); };
      if (version.ref !== app.ref || known.has(version.digest)) { skip(); continue; }
      if (want.digest !== undefined && version.digest !== want.digest) { skip(); continue; }
      // Another version under a number held marks the app. Its URL is not read whole again for an hour: with two of them
      // (one per source) the mark would take each in turn, and both were read whole at every check.
      if (app.pending && version.sequence === app.pending.sequence) {
        app = { ...app, equivocation: { sequence: version.sequence, digest: version.digest, at: this.now() } };
        outcome = "equivocation";
        if (apart) skip(); else this.refuseRead(url, version.digest, true);
        continue;
      }
      const plan = planAppUpdate(app, { ...version, permissions: bundle.manifest.permissions });
      if (plan.action === "refuse") {
        if (plan.decision === "equivocation") {
          app = { ...app, equivocation: { sequence: version.sequence, digest: version.digest, at: this.now() } };
          outcome = "equivocation";
          if (apart) skip(); else this.refuseRead(url, version.digest, true);
        } else skip();
        continue;
      }
      // Its publisher's revocations beside where it was found and the sources it names too, before it is taken: one revoked
      // there is not installed over the version that runs now.
      const beside = await this.readRevocations(app.ref, [url, ...(bundle.manifest.sources ?? []).slice(0, APP_BUNDLE_LIMITS.sources)], revokeRead, reach);
      if (beside) before = [...(before ?? []), ...beside];
      if (judge(version).status !== "ok") { skip(); continue; }
      // Judged again with the stores as held now: a store's index read while the bundle downloaded may revoke it.
      if (this.runStatus(version, await this.heldViews(), held()).status !== "ok") { skip(); continue; }
      if (app.pending && version.sequence < app.pending.sequence) { skip(); continue; }
      // One that installs by itself is taken only when its publisher's files answered (a file, or none there): one that
      // failed for a reason that may pass may revoke it. The installed version stays, and the check is tried again soon.
      if (plan.action === "install" && reach.failed) { updateHeld = true; break; }
      // A write refused (a full disk) takes nothing, but the check goes on: the revocations it read are kept below, so a
      // version revoked meanwhile stops even while its update cannot be stored. The next candidate would be refused too.
      let files: BundleFile;
      try { files = await this.writeBundle(version.digest, bytes); } catch { break; }
      wrote = { bytes: files.bytes, digest: version.digest };
      if (plan.action === "install") {
        const old = app;
        const next = this.versionRecord(app, bundle, files, url, app.store);
        const passed = old.pending && old.pending.sequence <= version.sequence ? old.pending : undefined;
        if (passed) delete next.pending;
        // Uninstalled while it downloaded, or changed by the person (pinned to a store too): not put back.
        if (!(await this.putAppIfUnchanged(next, stored, "version"))) break;
        app = stored = next;
        if (passed) await this.removeBundle(passed.bytes, passed.digest);
        await this.removeBundle(old.bytes, old.digest);
        outcome = "updated";
      } else {
        if (app.pending) dropped.push(app.pending);
        app = { ...app, pending: { sequence: version.sequence, digest: version.digest, manifest: bundle.manifest, added: plan.added as AppPermission[], ...files, from: url, at: this.now() } };
        outcome = "ask";
      }
      break;
    }
    // A version installed from elsewhere, or naming other sources: its publisher's revocations beside those too (and still
    // beside where the earlier ones came from).
    const after = await this.readRevocations(app.ref, revocationUrlsOf(app), revokeRead, reach, new Set(formerOf(app)));
    // What its publisher serves now, and of the ones kept those that stop the installed or the waiting version, or one
    // started here before an update (it may still run). While no file answers, every kept one stays (it may name a
    // version not found yet): a file that changes does not pile up.
    const revocations = before || after ? [...(before ?? []), ...(after ?? [])] : null;
    // Each one read is kept beside the record too (`APP_REVOCATIONS_KEY`): the record keeps only those that stop one of
    // these versions, and a file read later without one (moved, or serving part of the list) drops it from there. At
    // most `REVOCATIONS_KEPT.each` of one app are kept, so of more read only the last ones are, those that stop one of
    // these versions (read now or kept before) taken last: a file serving more is written once, not at every check with
    // its kept ones turned over, and one its publisher adds later that stops what runs is still kept.
    const versions = this.versionsOf(app);
    if (revocations) {
      const read = new Map(revocations.map((r) => [canonicalJson(r), r]));
      const stops = new Map(stopping(versions, [...kept, ...read.values()]).map((r) => [canonicalJson(r), r]));
      const keep = [...[...read].flatMap(([id, r]) => stops.has(id) ? [] : [r]), ...stops.values()].slice(-REVOCATIONS_KEPT.each);
      const keptIds = new Set(kept.map((r) => canonicalJson(r)));
      if (keep.some((r) => !keptIds.has(canonicalJson(r)))) {
        const tx = await this.writing(STORES.settings);
        keepRevocations(tx.objectStore(STORES.settings), new Map([[app.ref, keep]]), this.checkedRevocations, this.keptWritten);
        await done(tx);
      }
    }
    // A store's index carries some too: those that stop one of these are kept, as a store may drop them or be removed.
    const stays = revocations ? stopping(versions, app.revocations ?? []) : app.revocations ?? [];
    const carried = stopping(versions, storesRevoking(stores, app.ref));
    const merged = new Map([...stays, ...stopping(versions, revocations ?? []), ...carried].map((r) => [canonicalJson(r), r]));
    // Removed meanwhile: not put back, and the files this check fetched go too. Pinned, moved or unpinned meanwhile: the
    // record keeps the store it has at the write, and an update this check found under the store it looked at waits
    // only under that rule (`storedUnder`): its files go once the record without it is written.
    const current = await this.app(app.ref);
    if (current?.store !== stored.store) {
      const found = app.pending;
      app = storedUnder(app, current?.store);
      if (found && !app.pending) {
        dropped.push(found);
        if (outcome === "ask") outcome = "none";
      }
    }
    // None of its publisher's files answered (no network on the device, the host's own trouble), or a store did not:
    // not marked checked, so the check at start does not take it as fresh and the scheduled one tries again soon. One
    // not there is an answer; a file at a commit is none (it cannot hold anything new). An update held because one of
    // them failed so is tried again as soon.
    const unreached = storesUnreached || (reach.failed && !reach.answered) || updateHeld;
    const { revocations: _r, ...bare } = app;
    app = { ...bare, ...(merged.size && { revocations: [...merged.values()] }), ...(!unreached && { checkedAt: this.now() }) };
    // Nothing new but when it was checked, marked recently (or not marked again): not written (each Apps page visit
    // checks, and a write drops the record held for the app's calls). The mark is kept fresh enough for a reload to skip
    // the check at start.
    const idle = sameExceptChecked(app, stored) && (unreached || this.checkedWithin(stored.checkedAt, APP_CHECK_TIMINGS.freshMs / 2));
    const put = idle ? sameRecord(current, stored) : await this.putAppIfUnchanged(app, stored, "kept");
    // The files this check fetched go unless the record written holds them (installed or waiting): a write of their version
    // refused (the app pinned meanwhile) leaves them unnamed even when the record is written.
    const named = put && wrote && (app.digest === wrote.digest || app.pending?.digest === wrote.digest);
    const unused = new Map([...dropped, ...(wrote && !named ? [wrote] : [])].map((files) => [files.digest, files]));
    for (const files of unused.values()) await this.removeUnusedBundle(app.ref, files.bytes, files.digest);
    if (!put) return null;
    return { app, outcome, ...(unreached && { unreached: true as const }) };
  }

  // ---------- files again (a restored profile) ----------

  /**
   * Fetches an installed app's bundle again when it is not on this device (a profile restored from a backup, which
   * carries the installed list but no bundle: WISP 1200 § Where installed apps live). Only the installed digest is
   * taken, checked whole: from the URL it was installed from, the listings of the person's stores that name that digest,
   * then its `sources` (for an app installed from a store: only that store's listing, never its sources). Nothing
   * answers: it stays `needs-files`, and it never runs unchecked.
   */
  async fetchFiles({ ref }: { ref: string }): Promise<AppRunStatus> {
    return this.filesFetch(ref, true);
  }

  /**
   * `fetchFiles`, the pages told when the files come back (`tell`) or not: the update check fetches them for each app
   * without, as its own tell at its end has every page read the list again (one per app had each page read the whole
   * list once more per app, its file sizes and all). An Open that joins such a fetch is told with that check.
   */
  private async filesFetch(ref: string, tell: boolean): Promise<AppRunStatus> {
    const app = await this.installedOrFail(ref);
    const key = `${app.ref} ${app.digest}`;
    const under = this.filesFetches.get(key);
    if (under) return under;
    const fetching = this.fetchFilesOf(app, tell).finally(() => { this.filesFetches.delete(key); });
    this.filesFetches.set(key, fetching);
    return fetching;
  }

  private async fetchFilesOf(app: InstalledApp, tell: boolean): Promise<AppRunStatus> {
    const stores = await this.stores();
    if (await this.hasBundle(app.bytes, app.digest, app.manifest)) return this.runCheckOf(app, stores);
    // The version this build carries (a restored profile's built-in app): its files are here, no source is asked.
    const carried = this.builtIn(app.ref);
    if (carried && carried.digest === app.digest) {
      const held = await this.bundled(carried).catch(() => null);
      if (held) return this.filesBack(app, held.bytes, stores, tell);
    }
    // An app installed from a store asks only that store's listing (and the URL it came from), never its sources.
    const urls = [app.from];
    for (const s of stores) {
      if (app.store !== undefined && s.key !== app.store) continue;
      for (const listing of listingsOf(s.index, app.ref)) if (listing.digest === app.digest) urls.push(...listingUrls(listing.urls));
    }
    if (app.store === undefined) urls.push(...(app.manifest.sources ?? []));
    for (const url of new Set(urls.filter(isAppFetchUrl))) {
      // Peeked first, as the update check does: a URL that holds another version (its publisher moved on, a repository's
      // HEAD) is not read whole only to be skipped, at every open and every check.
      try { if ((await this.peekAt(url))?.digest !== app.digest) continue; } catch { continue; }
      // Nor, as at the update check, one whose whole read was refused for this very digest (each check and each Open
      // asks for missing files).
      if (this.readRefused(url, app.digest, false)) continue;
      let fetched: { bundle: AppBundle; bytes: Uint8Array };
      try { fetched = await this.fetchBundle(url); } catch (error) { this.refuseFailedRead(url, app.digest, error); continue; }
      // Another bundle whole than its peek showed (a host answering the range and the whole read apart): not read whole
      // again for that peek for an hour, as at the update check.
      if (fetched.bundle.digest !== app.digest) { this.refuseRead(url, app.digest); continue; }
      if (!bundleFits(app, fetched.bundle.manifest)) continue;
      return this.filesBack(app, fetched.bytes, stores, tell);
    }
    return { status: "needs-files" };
  }

  /**
   * The installed version's files, fetched again, written back. Where they are is written only over the record read
   * (as Install and the update check write): one changed while the files were written (another version installed, an
   * update accepted, another tab) is read and judged again, so the older record is never put back over it.
   */
  private async filesBack(app: InstalledApp, bytes: Uint8Array, stores: AddedAppStore[], tell: boolean): Promise<AppRunStatus> {
    const files = await this.writeBundle(app.digest, bytes);
    let now: InstalledApp | undefined;
    for (;;) {
      now = await this.app(app.ref);
      // Uninstalled meanwhile: its files go again.
      if (!now) {
        await this.removeBundle(files.bytes, app.digest);
        fail("not-installed", "This app is not installed");
      }
      // Another version installed meanwhile: the files fetched are not its own, and Open goes on with the one installed
      // (its files fetched in turn when they are not here either). Not through `fetchFiles`: a fetch of that version
      // under way may be waiting on this one.
      if (now.digest !== app.digest) {
        await this.removeUnusedBundle(app.ref, files.bytes, app.digest);
        return this.fetchFilesOf(now, tell);
      }
      // A store pinned meanwhile (Install of this version from a store's listing) is the one written. The files' hash
      // is kept with where they are, so a device move needs not read them again.
      if ((now.bytes === files.bytes && now.sha256 === files.sha256) || await this.putAppIfUnchanged({ ...now, ...files }, now, "kept")) break;
    }
    // Every page reads the list again, as when Open drops them: an Open from a chat's card (or another tab) fetched
    // them, and every card and row still said they were missing, its icon unread, until the next update check.
    if (tell) try { this.host.checked?.([]); } catch { /* a page's listener */ }
    return this.runCheckOf({ ...now, ...files }, stores);
  }

  // ---------- running ----------

  private async runCheckOf(app: InstalledApp, stores: AddedAppStore[], kept?: unknown): Promise<AppRunStatus> {
    if (!(await this.hasBundle(app.bytes, app.digest, app.manifest))) return { status: "needs-files" };
    // The kept ones judge too: one kept before its install screen wrote it on the record (a profile from an older build).
    return this.runStatus(app, this.storeViews(stores), [...(app.revocations ?? []), ...await this.keptRevocationsOf(app.ref, kept)]);
  }

  /** Before an app runs (WISP 1200 § Takedowns): revoked stops it, removed by a store of the person's warns. No request. */
  async runCheck({ ref }: { ref: string }): Promise<AppRunStatus> {
    return this.runCheckOf(await this.installedOrFail(ref), await this.stores());
  }

  /**
   * What the runner writes into its frame: the entry, from the bundle read back and checked again. A revoked version
   * never runs; one a store removed runs only when the person chose "Run anyway" (`runAnyway`).
   */
  async entry({ ref, runAnyway }: { ref: string; runAnyway?: boolean }): Promise<AppRunEntry> {
    let app = await this.installedOrFail(ref);
    let run = await this.runCheckOf(app, await this.stores());
    // Opened with its files missing (a restored profile): fetched again by digest first, or not run. Checked again once
    // they are here, with the record and the stores as they are now: a store added during the fetch counts.
    if (run.status === "needs-files") {
      await this.fetchFiles({ ref });
      app = await this.installedOrFail(ref);
      run = await this.runCheckOf(app, await this.stores());
    }
    if (run.status === "revoked") fail("revoked", "Its publisher revoked this version");
    if (run.status === "removed" && runAnyway !== true) fail("removed", `Removed by ${run.by[0]!.name}: ${run.by[0]!.reason}`);
    if (run.status === "needs-files") fail("needs-files", "This app's files are not on this device yet");
    // Run anyway is this run's alone: one started without it takes the pass from that version.
    if (run.status === "removed") this.anyway.add(`${app.ref} ${app.digest}`);
    else this.anyway.delete(`${app.ref} ${app.digest}`);
    const bundle = await this.verifiedBundle(app, true);
    const entry = bundle.files.get(bundle.manifest.entry) ?? fail("damaged", "The entry is missing");
    this.ran.add(app.ref);
    const versions = this.started.get(app.ref) ?? new Map<string, number>();
    this.started.set(app.ref, versions.set(app.digest, app.sequence));
    return { ref: app.ref, digest: app.digest, version: app.manifest.version, title: app.manifest.title, permissions: [...app.permissions], view: appViewOf(bundle.manifest), entry: utf8Decode(entry) };
  }

  /**
   * Where a file of the installed bundle lies in this device's file storage, for a client that hands the bytes to the
   * app itself (Desktop: Rust reads them, checks their SHA-256 and gives them to the app's window, so they never cross
   * the Ghostly window). The same checks as `file`; null where the bundle is not in such storage, and for the icon,
   * which `file` answers from memory.
   */
  async fileAt({ ref, path, digest }: { ref: string; path: string; digest?: string }): Promise<AppFileAt | null> {
    if (path === APP_ICON_PATH) return null;
    const app = await this.runningOrFail(ref, digest);
    if (digest !== undefined && digest !== app.digest) fail("no-file", "No such file in this app");
    if (app.bytes !== "native") return null;
    const bundle = await this.verifiedBundle(app, true);
    const file = typeof path === "string" ? bundle.files.get(path) : undefined;
    const listed = bundle.manifest.files.find((f) => f.path === path);
    if (!file || !listed) fail("no-file", "No such file in this app");
    // The bundle was read whole from its stored file (`readBundleBytes`): a file's place in its bytes is its place there.
    return { space: fileSpace(), id: bundleId(app.digest), offset: file.byteOffset, length: file.length, sha256: listed.sha256 };
  }

  /**
   * A file of the installed bundle, for the broker's `file` (`ghostly.file(path)`): a copy, which the broker transfers to
   * the app as it is. `digest`: the version the frame runs.
   */
  async file({ ref, path, digest }: { ref: string; path: string; digest?: string }): Promise<Uint8Array> {
    // Its icon still shows on the Apps page and in chats once it is stopped: a picture the publisher signed, nothing more.
    // A frame names the version it runs (`digest`): its icon is judged as its other files are.
    const app = path === APP_ICON_PATH && digest === undefined ? await this.installedOrFail(ref) : await this.runningOrFail(ref, digest);
    // A version that runs on after its update: its bundle went with the update, and the installed one's files are not its own.
    if (digest !== undefined && digest !== app.digest) fail("no-file", "No such file in this app");
    if (path === APP_ICON_PATH) {
      const icon = this.icons.has(app.digest) ? this.icons.get(app.digest) : await this.storedIcon(app);
      if (!icon) fail("no-file", "No such file in this app");
      return icon.slice();
    }
    const bundle = await this.verifiedBundle(app, true);
    if (typeof path !== "string" || !bundle.files.has(path)) fail("no-file", "No such file in this app");
    return bundle.files.get(path)!.slice();
  }

  // ---------- views ----------

  private async view(app: InstalledApp, stores: AddedAppStore[], kept?: unknown): Promise<InstalledAppView> {
    const { manifest } = app;
    const listedBy = this.listedBy(app, stores, app.store);
    const held = kept === undefined ? await this.keptValue() : kept;
    const revocations = [...(app.revocations ?? []), ...await this.keptRevocationsOf(app.ref, held)];
    const stopped = this.startedBefore(app).map((v) => ({ digest: v.digest, run: this.runStatus(v, this.storeViews(stores), revocations) })).filter((v) => v.run.status !== "ok");
    return {
      ref: app.ref, name: app.name, publisher: app.publisher, fingerprint: appFingerprint(app.publisher),
      title: manifest.title, tagline: manifest.tagline, ...(manifest.description !== undefined && { description: manifest.description }),
      version: manifest.version, sequence: app.sequence, digest: app.digest, permissions: [...app.permissions], view: appViewOf(manifest),
      from: app.from, icon: manifest.files.some((f) => f.path === "icon.png"),
      installedAt: app.installedAt, updatedAt: app.updatedAt,
      run: await this.runCheckOf(app, stores, held), listedBy, unknownPublisher: !listedBy.some((s) => s.kind === "curated"),
      ...(this.builtIn(app.ref)?.digest === app.digest && { builtIn: true as const }),
      ...(app.pending && { pending: { sequence: app.pending.sequence, version: app.pending.manifest.version, added: [...app.pending.added] } }),
      ...(app.equivocation && { equivocation: { sequence: app.equivocation.sequence, at: app.equivocation.at } }),
      ...(app.checkedAt !== undefined && { checkedAt: app.checkedAt }),
      ...(stopped.length && { stopped }),
    };
  }

  async list(): Promise<InstalledAppView[]> {
    // The kept revocations are read once for all of them: up to 1024, each read whole at every visit of the Apps page.
    const [apps, stores, kept] = await Promise.all([this.installed(), this.stores(), this.keptValue()]);
    return Promise.all(apps.sort((a, b) => a.installedAt - b.installedAt).map((a) => this.view(a, stores, kept)));
  }

  // ---------- uninstall ----------

  /**
   * Uninstalls an app: its bundle (and a waiting update's), its record and its storage in every scope. The person chose
   * it, after the offer of an export (`exportData`). A built-in app is marked removed in the same transaction, and one
   * the person never opened is only marked: no start and no update offers it again (WISP 1200 § Built-in apps).
   */
  async uninstall({ ref }: { ref: string }): Promise<void> {
    if (!isAppRef(ref)) fail("bad-ref", "Not an app reference");
    const app = await this.app(ref);
    const builtIn = this.builtIn(ref) !== undefined;
    if (!app && !builtIn) fail("not-installed", "This app is not installed");
    const tx = await this.writing([STORES.apps, STORES.appStorage, STORES.settings]);
    // Counted with the transaction, nothing awaited between: a write that sees the old count is in an older transaction,
    // whose row this delete takes; a later one is refused (`storageSet`). The record held goes now, so an app asked for
    // from here on is read after this delete.
    this.uninstalls.set(ref, (this.uninstalls.get(ref) ?? 0) + 1);
    this.held.delete(ref);
    // Its revocations stay (`APP_REVOCATIONS_KEY`): the record's as it is in this transaction, read before it goes.
    const record = tx.objectStore(STORES.apps).get(ref);
    record.onsuccess = () => keepRevocations(tx.objectStore(STORES.settings), new Map([[ref, (record.result as InstalledApp | undefined)?.revocations ?? []]]), this.checkedRevocations, this.keptWritten);
    tx.objectStore(STORES.apps).delete(ref);
    tx.objectStore(STORES.appStorage).delete(rowsOf(ref));
    if (builtIn) markBuiltIns(tx.objectStore(STORES.settings), (marks) => { marks.removed[ref] ??= this.now(); });
    try { await done(tx); } finally { this.held.delete(ref); }
    for (const key of [...this.usage.keys()]) if (key.startsWith(`${ref}\0`)) this.usage.delete(key);
    for (const key of [...this.loneKeys.keys()]) if (key.startsWith(`${ref}\0`)) this.loneKeys.delete(key);
    this.started.delete(ref);
    for (const key of [...this.anyway]) if (key.startsWith(`${ref} `)) this.anyway.delete(key);
    if (!app) return;
    await this.removeBundle(app.bytes, app.digest);
    if (app.pending) await this.removeBundle(app.pending.bytes, app.pending.digest);
  }
  /** Takes the "removed by the person" mark off a built-in app, if it has one. */
  private async keepBuiltIn(ref: string): Promise<void> {
    if ((await this.builtInMarks()).removed[ref] === undefined) return;
    const tx = await this.writing(STORES.settings);
    markBuiltIns(tx.objectStore(STORES.settings), (marks) => { delete marks.removed[ref]; });
    await done(tx);
  }

  // ---------- storage ----------

  private scopeOf(scope: unknown): string {
    if (scope === APP_SCOPE_ALONE || (typeof scope === "string" && this.host.isChat(scope))) return scope as string;
    fail("bad-scope", "Not a chat of this profile");
  }

  private keyOf(key: unknown): string {
    if (typeof key !== "string" || !key.length || byteLength(key) > APP_STORAGE_LIMITS.keyBytes) fail("bad-key", "A key is 1 to 256 bytes of text");
    return key;
  }

  /**
   * One scope's writes, one after another, so the count of bytes used stays true. A write takes its turn when it is
   * asked, before anything is awaited, and a read waits for the writes asked before it (`writesBefore`): the broker
   * forwards an app's calls in order, so a `storage.set` not awaited and then a `storage.get` read the old value.
   */
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => {});
    this.queues.set(id, settled);
    void settled.then(() => { if (this.queues.get(id) === settled) this.queues.delete(id); });
    return run;
  }
  private writesBefore(id: string): Promise<unknown> {
    return this.queues.get(id) ?? Promise.resolve();
  }

  /**
   * What a scope holds: its counter row, when the number of rows agrees with it (one key count, no value read). A
   * scope without one (written before it was kept) or where it disagrees (rows written by an older client) is
   * counted from its rows once.
   */
  private async usageOf(ref: string, scope: string): Promise<AppScopeCount> {
    const id = `${ref}\0${scope}`;
    const cached = this.usage.get(id);
    if (cached) return cached;
    const rows = await store(STORES.appStorage, "readonly");
    const [counter, n] = await Promise.all([
      wrap<AppStorageRow | undefined>(rows.get([ref, scope, COUNT_KEY])),
      wrap<number>(rows.count(keysOf(ref, scope))),
    ]);
    let used = counter ? readCount(counter.value) : n ? null : NO_ROWS;
    if (!used || used.rows !== n) {
      // The write that asked keeps the counter row from here on.
      const all = await wrap<AppStorageRow[]>((await store(STORES.appStorage, "readonly")).getAll(keysOf(ref, scope)));
      used = all.reduce((sum, r) => plus(sum, countOf(r)), NO_ROWS);
    }
    this.usage.set(id, used);
    return used;
  }

  /**
   * A chat removed, its rows gone (`db.deleteLink`): what this engine kept of every app's storage there goes too. A chat's
   * id comes from its invite, so the same invite joined again is the same scope: with the deleted chat's count still
   * held, its app found no keys yet every write refused as full until a restart.
   */
  forgetScope(scope: string): void {
    const of = (id: string) => id.slice(id.indexOf("\0") + 1) === scope;
    for (const id of [...this.usage.keys()]) if (of(id)) this.usage.delete(id);
    for (const id of [...this.keyReads.keys()]) if (of(id)) this.keyReads.delete(id);
    for (const id of [...this.loneKeys.keys()]) if (of(id)) this.loneKeys.delete(id);
  }

  async storageGet({ ref, scope, key, digest }: { ref: string; scope: string; key: string; digest?: string }): Promise<{ value: JsonValue } | null> {
    await this.writesBefore(`${ref}\0${scope}`);
    const app = await this.runningOrFail(ref, digest);
    const row = await this.rowOf(app.ref, this.scopeOf(scope), this.keyOf(key));
    return row ? { value: JSON.parse(row.value) as JsonValue } : null;
  }

  /**
   * The row an app's key names: its own, or else one kept under a key with a lone surrogate that the broker lists with
   * U+FFFD in its place. Such keys were kept before the broker refused them; without this, what `storage.keys` listed
   * could be neither read nor deleted, and its bytes stayed counted against the scope. Those keys are looked up among
   * the scope's kept ones (`loneKeysOf`), not read from the store: the keys from a surrogate on hold every key that
   * starts with an emoji, and reading them took 58 ms at 24,000 keys at each read, write and delete of a key with U+FFFD.
   */
  private async rowOf(ref: string, scope: string, key: string): Promise<AppStorageRow | undefined> {
    const row = await wrap<AppStorageRow | undefined>((await store(STORES.appStorage, "readonly")).get([ref, scope, key]));
    if (row || !key.includes(REPLACEMENT)) return row;
    const kept = [...await this.loneKeysOf(ref, scope)].find((k) => asListed(k) === key);
    return kept === undefined ? undefined : wrap<AppStorageRow | undefined>((await store(STORES.appStorage, "readonly")).get([ref, scope, kept]));
  }

  /**
   * A scope's keys kept with a lone surrogate, from one read of its keys. A write that commits after the read began
   * changes the set after it is filled (a write waits for the read's transaction), so `storageSet` and `storageDelete`
   * keep it in step. A failed read is tried again at the next call.
   */
  private loneKeysOf(ref: string, scope: string): Promise<Set<string>> {
    const id = `${ref}\0${scope}`;
    const held = this.loneKeys.get(id);
    if (held) return held.read;
    const keys = new Set<string>();
    const read = (async () => {
      const all = await wrap((await store(STORES.appStorage, "readonly")).getAllKeys(keysOf(ref, scope))) as [string, string, string][];
      for (const k of all) if (isLone(k[2])) keys.add(k[2]);
      return keys;
    })();
    this.loneKeys.set(id, { keys, read });
    void read.catch(() => { if (this.loneKeys.get(id)?.read === read) this.loneKeys.delete(id); });
    return read;
  }

  /**
   * Keeps a JSON value under a key: at most 64 KiB, and 5 MiB for every key of this app in this scope, each counted
   * as `costOf` says. A scope already past that (filled under an older count) still takes a write that does not grow
   * it, so the app can make room.
   */
  async storageSet({ ref, scope, key, value, digest }: { ref: string; scope: string; key: string; value: unknown; digest?: string }): Promise<void> {
    const uninstalls = this.uninstalls.get(ref);
    // The value as it was asked, not as it is at the write's turn.
    let text: string | undefined;
    try { text = JSON.stringify(value); } catch { text = undefined; }
    await this.serial(`${ref}\0${scope}`, async () => {
      const app = await this.runningOrFail(ref, digest);
      const where = this.scopeOf(scope), name = this.keyOf(key);
      if (typeof text !== "string") fail("bad-value", "A value is JSON");
      const valueBytes = byteLength(text);
      if (valueBytes > APP_STORAGE_LIMITS.valueBytes) fail("too-large", "A value is at most 64 KiB");
      const size = byteLength(name) + valueBytes;
      const used = await this.usageOf(app.ref, where);
      // A key kept with a lone surrogate that the app writes by its listed form is the same key: its row is replaced, not
      // kept beside the new one, listed twice and read back once the new one is deleted.
      const old = await this.rowOf(app.ref, where, name);
      const next = plus(old ? plus(used, countOf(old, -1)) : used, countOf({ key: name, size }));
      if (costOf(next) > APP_STORAGE_LIMITS.scopeBytes && costOf(next) > costOf(used)) fail("full", "This app's storage in this chat is full (5 MiB)");
      const writing = (await this.writing(STORES.appStorage)).objectStore(STORES.appStorage);
      // The chat may have been deleted while this write waited its turn and read. Asked again here, with nothing awaited
      // before the put: a chat still one now is deleted by a later transaction, which takes this row; one already gone
      // gets no row, since nothing would ever remove it.
      if (where !== APP_SCOPE_ALONE && !this.host.isChat(where)) {
        this.usage.delete(`${app.ref}\0${where}`);
        fail("bad-scope", "Not a chat of this profile");
      }
      // The same for the app: uninstalled since this write was asked, its rows are gone and this one would stay.
      if (this.uninstalls.get(app.ref) !== uninstalls) {
        this.usage.delete(`${app.ref}\0${where}`);
        fail("not-installed", "This app is not installed");
      }
      if (old && old.key !== name) writing.delete([app.ref, where, old.key]);
      writing.put({ ref: app.ref, scope: where, key: name, value: text, size } satisfies AppStorageRow);
      await committed(writing.put(counterRow(app.ref, where, next)));
      this.usage.set(`${app.ref}\0${where}`, next);
      const lone = this.loneKeys.get(`${app.ref}\0${where}`)?.keys;
      if (old) lone?.delete(old.key);
      if (isLone(name)) lone?.add(name);
    });
  }

  async storageDelete({ ref, scope, key, digest }: { ref: string; scope: string; key: string; digest?: string }): Promise<void> {
    const uninstalls = this.uninstalls.get(ref);
    await this.serial(`${ref}\0${scope}`, async () => {
      const app = await this.runningOrFail(ref, digest);
      const where = this.scopeOf(scope), name = this.keyOf(key);
      const used = await this.usageOf(app.ref, where);
      const old = await this.rowOf(app.ref, where, name);
      if (!old) return;
      const next = plus(used, countOf(old, -1));
      const writing = (await this.writing(STORES.appStorage)).objectStore(STORES.appStorage);
      // The chat deleted or the app uninstalled since the row was read, as in `storageSet`: its rows are gone, and the
      // count written here would stay for the same chat joined again, or a reinstall.
      if (where !== APP_SCOPE_ALONE && !this.host.isChat(where)) {
        this.usage.delete(`${app.ref}\0${where}`);
        fail("bad-scope", "Not a chat of this profile");
      }
      if (this.uninstalls.get(app.ref) !== uninstalls) {
        this.usage.delete(`${app.ref}\0${where}`);
        fail("not-installed", "This app is not installed");
      }
      writing.delete([app.ref, where, old.key]);
      await (next.rows ? committed(writing.put(counterRow(app.ref, where, next))) : committed(writing.delete([app.ref, where, COUNT_KEY])));
      this.usage.set(`${app.ref}\0${where}`, next);
      this.loneKeys.get(`${app.ref}\0${where}`)?.keys.delete(old.key);
    });
  }

  async storageKeys({ ref, scope, digest }: { ref: string; scope: string; digest?: string }): Promise<string[]> {
    await this.writesBefore(`${ref}\0${scope}`);
    const app = await this.runningOrFail(ref, digest);
    const where = this.scopeOf(scope);
    return this.keysOnce(`${app.ref}\0${where}`, async () => {
      const keys = await wrap((await store(STORES.appStorage, "readonly")).getAllKeys(keysOf(app.ref, where))) as [string, string, string][];
      return keys.map((k) => k[2]);
    });
  }

  /**
   * One read of a scope's keys at a time. Every call made while one runs shares the single read that starts after it, so
   * it still sees each write done before it was made: 50 calls a second on a full scope held the profile's database,
   * a chat message's write waited 17 s behind them.
   */
  private keysOnce(id: string, read: () => Promise<string[]>): Promise<string[]> {
    const waiting = this.keyReads.get(id);
    if (waiting) return waiting.next ??= waiting.running.then(() => this.keysStart(id, read), () => this.keysStart(id, read));
    return this.keysStart(id, read);
  }

  private keysStart(id: string, read: () => Promise<string[]>): Promise<string[]> {
    const slot: { running: Promise<string[]>; next?: Promise<string[]> } = { running: read() };
    this.keyReads.set(id, slot);
    void slot.running.catch(() => {}).then(() => { if (this.keyReads.get(id) === slot && !slot.next) this.keyReads.delete(id); });
    return slot.running;
  }

  /** An app's storage in every scope, as export files (WISP 1200 § Where installed apps live), offered before an uninstall. */
  async exportData({ ref }: { ref: string }): Promise<AppDataExport[]> {
    return (await this.exportDataText({ ref })).map(({ app, scope, entries }) => {
      const out: AppDataExport = { ghostlyAppData: 1, app, scope, entries: {} };
      // Defined, not assigned: a key named `__proto__` is kept, where an assignment would set the file's prototype and lose it.
      for (const [key, json] of entries) Object.defineProperty(out.entries, key, { value: JSON.parse(json) as JsonValue, enumerable: true, writable: true, configurable: true });
      return out;
    });
  }

  /**
   * `exportData` with each value as the JSON text it is kept as, for a file written without parsing and writing every
   * value again. Read a scope at a time, the thread let go between them: ten chats of 5 MiB read at once held it for
   * the whole read.
   */
  async exportDataText({ ref }: { ref: string }): Promise<AppDataExportText[]> {
    const app = await this.installedOrFail(ref);
    const scopes: string[] = [];
    const index = (await store(STORES.appStorage, "readonly")).index(APP_STORAGE_SCOPE_INDEX);
    await new Promise<void>((resolve, reject) => {
      const request = index.openKeyCursor(rowsOf(app.ref), "nextunique");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve();
        scopes.push((cursor.key as [string, string])[1]);
        cursor.continue();
      };
    });
    const out: AppDataExportText[] = [];
    for (const [i, scope] of scopes.entries()) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 0));
      // The app's own rows: the scope's kept count is not one of its keys.
      const rows = await wrap<AppStorageRow[]>((await store(STORES.appStorage, "readonly")).getAll(keysOf(app.ref, scope)));
      if (rows.length) out.push({ app: app.ref, scope, entries: rows.map((row) => [row.key, row.value]) });
    }
    return out;
  }
}
