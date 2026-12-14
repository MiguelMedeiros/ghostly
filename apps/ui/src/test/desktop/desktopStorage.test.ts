import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerFileBytes, resetFileBytes, type FileBytes } from "@ghostly/browser/shared/fileBytes";
import { RECOUNT_AFTER_MS, readDesktopStorage, storageBreakdown, useDesktopStorage } from "../../lib/desktopStorage";

// covers: settings.storage-used

const tauri = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => {
    throw new Error("Not running in Tauri");
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

/**
 * "Storage used" on the Desktop (lib/desktopStorage): the WebView's estimate, the profiles' SQLite message stores on
 * disk (`message_store_query` `getDiskUsage`), the app's settings, and the profile's files on disk (`file_bytes_usage`),
 * added up; the parts behind the ⓘ.
 */

afterEach(() => {
  delete (navigator as { storage?: unknown }).storage;
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(async () => {
    throw new Error("Not running in Tauri");
  });
  resetFileBytes();
});

describe("the breakdown", () => {
  it("adds every part it could measure, staged copies only when there are some", () => {
    expect(storageBreakdown({ app: 2000, local: 100, files: { files: 5000, count: 3, staged: 700 } })).toEqual({
      total: 7800,
      parts: [{ key: "app", bytes: 2000 }, { key: "local", bytes: 100 }, { key: "files", bytes: 5000, count: 3 }, { key: "staged", bytes: 700 }],
    });
    expect(storageBreakdown({ app: 2000, local: 100, files: { files: 0, count: 0, staged: 0 } }).parts.map((p) => p.key)).toEqual(["app", "local", "files"]);
  });

  it("leaves out what nobody could measure, and still counts the settings", () => {
    expect(storageBreakdown({ app: null, local: 100, files: null })).toEqual({ total: 100, parts: [{ key: "local", bytes: 100 }] });
  });
});

describe("reading it", () => {
  it("asks the WebView and Rust, counting SQLite message stores in app data even when the WebView gives no estimate", async () => {
    Object.defineProperty(navigator, "storage", { configurable: true, value: { estimate: vi.fn(async () => ({ usage: 4096, quota: 1e9 })) } });
    tauri.invoke.mockImplementation(async (command, args) => {
      if (command === "message_store_query" && (args?.query as { op?: string } | undefined)?.op === "getDiskUsage") return 2_000_000;
      throw new Error(`unexpected ${command}`);
    });
    const usage = vi.fn(async () => ({ files: 10, count: 1, staged: 0 }));
    registerFileBytes("native", async () => ({ kind: "native", usage }) as unknown as FileBytes, true);
    expect(await readDesktopStorage(50)).toEqual({ app: 2_004_096, local: 50, files: { files: 10, count: 1, staged: 0 } });

    // WebViews that report no IndexedDB estimate still show the SQLite message stores' bytes on disk.
    Object.defineProperty(navigator, "storage", { configurable: true, value: undefined });
    expect(await readDesktopStorage(50)).toEqual({ app: 2_000_000, local: 50, files: { files: 10, count: 1, staged: 0 } });
  });

  it("counts again once the engine has deleted the chats' files, which it does after the page let them go", async () => {
    vi.useFakeTimers();
    try {
      // Rust counts 6 MB of files until the engine deletes them, a moment after Delete all chats changed `local`.
      let onDisk = 6_000_000;
      registerFileBytes("native", async () => ({ kind: "native", usage: async () => ({ files: onDisk, count: onDisk ? 1 : 0, staged: 0 }) }) as unknown as FileBytes, true);
      const { result, rerender } = renderHook(({ local }) => useDesktopStorage(true, local), { initialProps: { local: 900 } });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(result.current?.files?.files).toBe(6_000_000);
      rerender({ local: 300 });
      await act(() => vi.advanceTimersByTimeAsync(10));
      onDisk = 0;
      await act(() => vi.advanceTimersByTimeAsync(Math.max(...RECOUNT_AFTER_MS)));
      expect(result.current).toEqual({ app: null, local: 300, files: { files: 0, count: 0, staged: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still counts again when a long chat's files go only seconds later, after its messages", async () => {
    vi.useFakeTimers();
    try {
      // A chat's files are deleted once its messages are: in the Linux WebView, 100,000 messages took 7.3 s.
      let onDisk = 6_000_000;
      registerFileBytes("native", async () => ({ kind: "native", usage: async () => ({ files: onDisk, count: onDisk ? 1 : 0, staged: 0 }) }) as unknown as FileBytes, true);
      const { result, rerender } = renderHook(({ local }) => useDesktopStorage(true, local), { initialProps: { local: 900 } });
      await act(() => vi.advanceTimersByTimeAsync(10));
      rerender({ local: 300 });
      await act(() => vi.advanceTimersByTimeAsync(7_500));
      onDisk = 0;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(result.current?.files?.files).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on without a part that fails or does not exist", async () => {
    Object.defineProperty(navigator, "storage", { configurable: true, value: { estimate: vi.fn(async () => { throw new Error("no"); }) } });
    registerFileBytes("native", async () => ({ kind: "native", usage: async () => { throw new Error("No such space"); } }) as unknown as FileBytes, true);
    expect(await readDesktopStorage(50)).toEqual({ app: null, local: 50, files: null });
    resetFileBytes();
    Object.defineProperty(navigator, "storage", { configurable: true, value: undefined });
    expect(await readDesktopStorage(0)).toEqual({ app: null, local: 0, files: null });
  });
});
