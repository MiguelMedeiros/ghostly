import { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from "react";
import { servicesPlatform, type FileTransferState } from "../lib/platform";
import { sameValue } from "../lib/sameValue";

/** The platform's ephemeral services, or null where they are not available yet. Re-renders on change. */
export function useServicesPlatform() {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => servicesPlatform?.subscribe(refresh), []);
  return servicesPlatform;
}

/**
 * The wallets' platform, for money in a message: it re-renders only when the wallets' state changes, so a chat full of
 * invoices and tokens does not redraw every card (and its QR code) on every change of the engine's state, up to 20 a
 * second while a file moves. What a card reads of the wallets (`getState`, `forNetwork`) is read live as before.
 */
export function useWalletPlatform() {
  useSyncExternalStore(subscribeState, walletSnapshot);
  return servicesPlatform?.wallet;
}

const subscribeState = (listener: () => void) => servicesPlatform?.subscribe(listener) ?? (() => {});

/**
 * The wallets' state as last drawn: the engine sends its state anew each time, so a copy with the same content is the
 * one already drawn. Compared once per state, whatever the number of cards that ask.
 */
let walletRead: unknown = null;
let walletKept: unknown = null;
function walletSnapshot(): unknown {
  const now = servicesPlatform?.wallet?.getState() ?? null;
  if (now !== walletRead) {
    walletRead = now;
    if (!sameValue(now, walletKept)) walletKept = now;
  }
  return walletKept;
}

/** What `select` reads of the platform, re-rendering only when it changes by content (a contact's ways of paying, say). */
export function usePlatformValue<T>(select: () => T): T {
  const last = useRef<T | undefined>(undefined);
  const snapshot = () => {
    const now = select();
    if (!sameValue(now, last.current)) last.current = now;
    return last.current as T;
  };
  return useSyncExternalStore(subscribeState, snapshot);
}

/**
 * A file's transfer where the message carries one: it re-renders only when that transfer changes, so a list of
 * messages does not redraw on every file's progress, nor its files on every change of the engine's state.
 */
export function useTransfer(fileId?: string) {
  const subscribe = useCallback((listener: () => void) => (fileId && servicesPlatform?.subscribe(listener)) || (() => {}), [fileId]);
  // The engine sends its state anew each time: the same transfer by content is the one already drawn.
  const last = useRef<FileTransferState | null>(null);
  const snapshot = useCallback(() => {
    const now = fileId ? servicesPlatform?.getTransfer(fileId) ?? null : null;
    if (!sameValue(now, last.current)) last.current = now;
    return last.current;
  }, [fileId]);
  const transfer = useSyncExternalStore(subscribe, snapshot);
  // No transfer yet is not "finished" while the engine is still putting its kept transfers back after a start.
  const restoring = useSyncExternalStore(subscribe, () => !!fileId && servicesPlatform?.transfersRestored?.() === false) && transfer === null;
  const { stored, reading } = useStoredTransfer(fileId, transfer?.state ?? null, restoring);
  return { platform: servicesPlatform, transfer: transfer ?? stored, restoring: restoring || reading };
}

/**
 * What `select` reads of a file's transfer, re-rendering only when that changes by content: what needs only whether a
 * file failed is not drawn again at each step of its progress, up to 20 a second. Nothing is read without a file.
 * One the engine shows none of is what its record says (`useStoredTransfer`), as `useTransfer` reads it.
 */
export function useTransferValue<T>(fileId: string | undefined, select: (transfer: FileTransferState | null) => T): T {
  const subscribe = useCallback((listener: () => void) => (fileId && servicesPlatform?.subscribe(listener)) || (() => {}), [fileId]);
  // Only whether it shows one, and in which state, for the record's read: not a redraw at each step of its progress.
  const shown = useSyncExternalStore(subscribe, () => (fileId ? servicesPlatform?.getTransfer(fileId)?.state ?? null : null));
  const restoring = useSyncExternalStore(subscribe, () => !!fileId && servicesPlatform?.transfersRestored?.() === false);
  const { stored } = useStoredTransfer(fileId, shown, restoring);
  const last = useRef<{ value: T } | null>(null);
  const snapshot = () => {
    const now = select(fileId ? servicesPlatform?.getTransfer(fileId) ?? stored : null);
    if (!last.current || !sameValue(now, last.current.value)) last.current = { value: now };
    return last.current.value;
  };
  return useSyncExternalStore(subscribe, snapshot);
}

/**
 * Whether a file the engine shows no transfer of may still have one its record says (`storedTransfer`): a group's file
 * received, waiting for its person's Download, or a 1:1 file that ended failed, declined or cancelled (the engine keeps
 * no view of one that ended before this run, nor of one that ended long enough ago in it). A group's file sent from
 * here is all here.
 */
const recordSays = (fileId: string | undefined): fileId is string =>
  !!fileId && !!servicesPlatform?.storedTransfer && (!fileId.startsWith("group-") || fileId.includes("-in-"));

/**
 * The transfer a file's record says while the engine shows none (`recordSays`), read once per file id for every bubble
 * that shows it. `reading`: a group's file received is not taken as finished until its record has said (most such wait
 * for a Download). A 1:1 file reads as it did with no transfer (finished, as nearly all are) until its record says it
 * ended otherwise: drawn as loading meanwhile, every file of a chat's history said Loading… for a moment.
 * `shown`: the state of the transfer the engine shows, or null for none.
 */
function useStoredTransfer(fileId: string | undefined, shown: FileTransferState["state"] | null, restoring: boolean) {
  const reads = recordSays(fileId);
  const wanted = reads && shown === null && !restoring;
  const [, read] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!fileId || !reads) return;
    // A transfer shows: what the record said may change before the next time it shows none. One that finished is not
    // shown for long (the engine keeps few views of finished files): it stays so, with nothing to read.
    if (!wanted) { if (shown === "done") storedTransfers.set(fileId, null); else if (shown) storedTransfers.delete(fileId); return; }
    if (storedTransfers.has(fileId)) return;
    let cancelled = false;
    void readStoredTransfer(fileId).then(() => { if (!cancelled) read(); });
    return () => { cancelled = true; };
  }, [fileId, reads, wanted, shown]);
  const known = wanted && storedTransfers.has(fileId!);
  return { stored: known ? storedTransfers.get(fileId!)! : null, reading: wanted && !known && fileId!.startsWith("group-") };
}

/** What a file's record said while the engine showed no transfer for it, by file id: read once until one shows. */
const storedTransfers = new Map<string, FileTransferState | null>();
const storedReads = new Map<string, Promise<void>>();

/** Reads it once for every bubble that shows the file (its message's bubble and its menu ask together). */
function readStoredTransfer(fileId: string): Promise<void> {
  let reading = storedReads.get(fileId);
  if (!reading) {
    reading = (servicesPlatform?.storedTransfer?.(fileId) ?? Promise.resolve(null)).catch(() => null)
      .then((transfer) => { storedTransfers.set(fileId, transfer); }).finally(() => storedReads.delete(fileId));
    storedReads.set(fileId, reading);
  }
  return reading;
}
