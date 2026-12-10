import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { fileBytesOf, fileSpace, type FileUsage } from "@ghostly/browser/shared/fileBytes";
import { androidApp } from "./touchOnly";

/**
 * "Storage used" on the Desktop. A browser's `navigator.storage.estimate()` counts every database and file of the
 * site, so the web app shows it; the Desktop keeps messages in native SQLite (`messages/<space>/messages.sqlite`,
 * apps/desktop/src/message_store.rs) and files as real files in its data folder (`files/<space>/`,
 * apps/desktop/src/file_store.rs), neither of which any estimate of the WebView sees. So the Desktop adds up:
 *
 * - `app`: the WebView's own storage (IndexedDB, where keys and links are), as its estimate says, plus the SQLite
 *   message stores on disk across every profile on this device.
 * - `local`: the app's small settings (localStorage), counted as before.
 * - `files`: this profile's files, from Rust, and how many.
 * - `staged`: copies staged for a save, from Rust: a backup being made, a file on its way through the save dialog.
 *
 * The HyperDHT sidecar keeps nothing on disk, and the device record (`devices/<profile>`) is a few hundred bytes.
 */
export interface DesktopStorage {
  app: number | null;
  local: number;
  files: FileUsage | null;
}

export type StoragePartKey = "app" | "local" | "files" | "staged";
export interface StoragePart { key: StoragePartKey; bytes: number; count?: number }

/** The total and the parts behind it: a part nobody could measure is left out, and so are staged copies when there are none. */
export function storageBreakdown({ app, local, files }: DesktopStorage): { total: number; parts: StoragePart[] } {
  const parts: StoragePart[] = [];
  if (app !== null) parts.push({ key: "app", bytes: app });
  parts.push({ key: "local", bytes: local });
  if (files) {
    parts.push({ key: "files", bytes: files.files, count: files.count });
    if (files.staged > 0) parts.push({ key: "staged", bytes: files.staged });
  }
  return { total: parts.reduce((sum, part) => sum + part.bytes, 0), parts };
}

/** What the WebView says it uses, or null where it does not say. */
async function webViewUsage(): Promise<number | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return typeof estimate?.usage === "number" && Number.isFinite(estimate.usage) ? estimate.usage : null;
  } catch {
    return null;
  }
}

/** What every profile's SQLite message store on this computer takes on disk, or null outside Desktop. */
async function messagesUsage(): Promise<number | null> {
  if (androidApp()) return null;
  try {
    const bytes = await invoke<unknown>("message_store_query", {
      space: fileSpace(),
      query: { op: "getDiskUsage" },
    });
    return typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** What the active profile's files take, or null when Rust could not say. */
async function filesUsage(): Promise<FileUsage | null> {
  try {
    const native = await fileBytesOf("native");
    return native?.usage ? await native.usage() : null;
  } catch {
    return null;
  }
}

export async function readDesktopStorage(local: number): Promise<DesktopStorage> {
  const [webView, messages, files] = await Promise.all([webViewUsage(), messagesUsage(), filesUsage()]);
  const app = webView === null && messages === null ? null : (webView ?? 0) + (messages ?? 0);
  return { app, local, files };
}

/**
 * When the count is read again after `local` changed (chats deleted): at once, and then for a minute more. The engine
 * deletes a chat's files and rows after the page let the chat go, and says nothing once they are gone, so a read in the
 * same moment still counted every one of them, and "Storage used" kept the deleted files until Settings was opened
 * again. A chat's files go only after its messages: in the Linux WebView, 100,000 messages took 7 s to delete, and
 * 200,000 across 50 chats 15 s.
 */
export const RECOUNT_AFTER_MS = [0, 1_000, 5_000, 15_000, 30_000, 60_000];

/** The Desktop's storage, read when Settings opens and again when `local` changes (chats deleted, `RECOUNT_AFTER_MS`); null elsewhere. */
export function useDesktopStorage(desktop: boolean, local: number): DesktopStorage | null {
  const [storage, setStorage] = useState<DesktopStorage | null>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    // Opened once a read went: Settings sets `local` from its first 0 as it opens, before any, and that is no deletion.
    const read = () => { opened.current = true; void readDesktopStorage(local).then((read) => { if (live) setStorage(read); }); };
    const timers = (opened.current ? RECOUNT_AFTER_MS : [0]).map((ms) => setTimeout(read, ms));
    return () => { live = false; timers.forEach(clearTimeout); };
  }, [desktop, local]);
  return desktop ? storage : null;
}
