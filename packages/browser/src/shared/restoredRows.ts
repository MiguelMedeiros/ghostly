import { readAppRevocation } from "@ghostly/core";
import { STORES, openDb } from "./idb";

/**
 * What a restore changes in the money a backup carries (WISP 05 § Restoring). A bundle holds the wallet as it stood
 * when the backup was made, and the profile it came from may have gone on since: none of it is taken at its word.
 */
export const RESTORED_WALLET_STORES: readonly string[] = [STORES.proofs, STORES.swaps, STORES.melts, STORES.quotes, STORES.intents];

/** One row of `store` as a restore writes it. A row of any other store, or one that is not what it should be, is kept as it is. */
export function restoredWalletRow(store: string, value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (store === STORES.proofs) {
    // Ecash as it was when the backup was made: what was spent since is found by asking the mint, once the wallet runs.
    const proof = value as { secret?: unknown; reserved?: boolean };
    return typeof proof.secret === "string" && !proof.reserved ? { ...proof, unchecked: true } : value;
  }
  // A swap, a Lightning payment or an invoice as it stood when the backup was made: the profile it came from may have
  // finished it since and spent what it brought (the change of a payment, the ecash of an invoice). What it brings here
  // is checked like the copy's ecash.
  if (store === STORES.swaps || store === STORES.melts || store === STORES.quotes) return { ...value, restored: true };
  if (store === STORES.intents) {
    // An older copy cannot prove an unfinished attempt was never sent; it may not authorize a new one.
    const intent = value as { review?: { state?: string; method?: string } };
    // An on-chain review never approved stays unapproved: only Approve on this profile could send it, and a copy has none.
    if (intent.review?.method === "bitcoin" && intent.review.state === "pending") return { ...intent, review: { ...intent.review, state: "cancelled" } };
    return intent.review && ["pending", "submitted", "unknown"].includes(intent.review.state ?? "") ? { ...intent, review: { ...intent.review, state: "unknown" } } : value;
  }
  return value;
}

/** The app stores a restore rewrites (WISP 1200): the installed apps' records and the stores added. */
export const RESTORED_APP_STORES: readonly string[] = [STORES.apps, STORES.appStores];

/**
 * One row of an app store as a restore writes it. A store added keeps where it is read and the person's choices, never
 * an index (nor what was taken of one): nothing in a backup proves its signature, so it is read and checked again. An
 * installed app keeps only the revocations whose signatures verify. A row of any other store is kept as it is.
 */
export function restoredAppRow(store: string, value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (store === STORES.appStores) {
    const { key, url, copyUrl, addedAt, preloaded, removed } = value as Record<string, unknown>;
    return { key, url, ...(copyUrl !== undefined && { copyUrl }), addedAt, ...(preloaded !== undefined && { preloaded }), ...(removed !== undefined && { removed }) };
  }
  if (store === STORES.apps) {
    const app = value as { ref?: unknown; revocations?: unknown };
    if (app.revocations === undefined) return value;
    const { revocations, ...rest } = app;
    const kept = Array.isArray(revocations) ? revocations.filter((r) => {
      const read = readAppRevocation(r);
      return read.ok && read.revocation.statement.app === app.ref;
    }) : [];
    return kept.length ? { ...rest, revocations: kept } : rest;
  }
  return value;
}

/**
 * The same, for a restore that brought the profile's database back whole (the headless CLI's): every row of the app
 * stores is rewritten as `restoredAppRow` says, in one transaction, before the engine reads any. Doing it twice changes
 * nothing more.
 */
export async function markRestoredApps(): Promise<void> {
  const db = await openDb();
  const names = RESTORED_APP_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (!names.length) return;
  const tx = db.transaction(names, "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The restored apps could not be read"));
    tx.onerror = () => reject(tx.error ?? new Error("The restored apps could not be read"));
  });
  for (const name of names) {
    const walk = tx.objectStore(name).openCursor();
    walk.onsuccess = () => {
      const cursor = walk.result;
      if (!cursor) return;
      const next = restoredAppRow(name, cursor.value);
      if (next !== cursor.value) cursor.update(next);
      cursor.continue();
    };
  }
  return done;
}

/**
 * The same, for a restore that brought the profile's database back whole (the headless CLI's): every wallet row of
 * this profile's database is rewritten as `restoredWalletRow` says, in one transaction, before the engine reads any.
 * Doing it twice changes nothing more.
 */
export async function markRestoredWallet(): Promise<void> {
  const db = await openDb();
  const names = RESTORED_WALLET_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (!names.length) return;
  const tx = db.transaction(names, "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The restored wallet could not be marked"));
    tx.onerror = () => reject(tx.error ?? new Error("The restored wallet could not be marked"));
  });
  for (const name of names) {
    const walk = tx.objectStore(name).openCursor();
    walk.onsuccess = () => {
      const cursor = walk.result;
      if (!cursor) return;
      const next = restoredWalletRow(name, cursor.value);
      if (next !== cursor.value) cursor.update(next);
      cursor.continue();
    };
  }
  return done;
}

/**
 * Files a light backup left out (WISP 05 § Light backups), for a restore that brought the database back whole (the
 * headless CLI's): each record is marked `leftOut`, and nothing of it says any longer where its bytes were. A file
 * not in the database is passed over. Doing it twice changes nothing more.
 */
export async function markLeftOutFiles(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const db = await openDb();
  const tx = db.transaction([STORES.files, STORES.fileState], "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The files left out could not be marked"));
    tx.onerror = () => reject(tx.error ?? new Error("The files left out could not be marked"));
  });
  const files = tx.objectStore(STORES.files), states = tx.objectStore(STORES.fileState);
  for (const id of ids) {
    const read = files.get(id);
    read.onsuccess = () => {
      const record = read.result as { blob?: unknown; bytes?: unknown } | undefined;
      if (!record) return;
      const { blob: _blob, bytes: _bytes, ...rest } = record;
      files.put({ ...rest, leftOut: true });
    };
    const state = states.get(id);
    state.onsuccess = () => {
      // Nor that its bytes came back after an earlier restore (`leftOut: false`), read over the record's mark.
      const value = state.result as { bytes?: unknown; leftOut?: unknown } | undefined;
      if (!value || !("bytes" in value || "leftOut" in value)) return;
      const { bytes: _bytes, leftOut: _leftOut, ...rest } = value;
      states.put(rest);
    };
  }
  return done;
}

/**
 * A chat's ratchet (WISP 4xx), for a restore that brought the database back whole (the headless CLI's): dropped from
 * every chat, so the restored copy starts a new session with each contact and never seals with keys the profile it
 * came from used. A backup made before backups left it out carries it. Doing it twice changes nothing more.
 */
export async function forgetRatchets(): Promise<void> {
  const db = await openDb();
  if (!db.objectStoreNames.contains(STORES.links)) return;
  const tx = db.transaction([STORES.links], "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The restored chats could not be read"));
    tx.onerror = () => reject(tx.error ?? new Error("The restored chats could not be read"));
  });
  const walk = tx.objectStore(STORES.links).openCursor();
  walk.onsuccess = () => {
    const cursor = walk.result;
    if (!cursor) return;
    const { ratchetState, ...link } = cursor.value as { ratchetState?: unknown };
    if (ratchetState !== undefined) cursor.update(link);
    cursor.continue();
  };
  return done;
}

/**
 * A profile's shared services, for a restore that brought the database back whole (the headless CLI's): each one
 * that was on is turned off. Its target is a loopback address of the machine the backup came from, and here the same
 * address may answer as another app: the person turns each back on where they know what it reaches, its grants kept.
 * Doing it twice changes nothing more.
 */
export async function turnOffServices(): Promise<void> {
  const db = await openDb();
  if (!db.objectStoreNames.contains(STORES.services)) return;
  const tx = db.transaction([STORES.services], "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The restored services could not be read"));
    tx.onerror = () => reject(tx.error ?? new Error("The restored services could not be read"));
  });
  const walk = tx.objectStore(STORES.services).openCursor();
  walk.onsuccess = () => {
    const cursor = walk.result;
    if (!cursor) return;
    const service = cursor.value as { enabled?: unknown };
    if (service && typeof service === "object" && service.enabled !== false) cursor.update({ ...service, enabled: false });
    cursor.continue();
  };
  return done;
}
