import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { engine } from "@ghostly/browser/platform/engine";
import { clearAllData } from "../../lib/clearData";
import { flushEngineUnreadCounts, getUnreadCount, holdsUnsaved, loadSession, markEngineSession, saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";

// covers: app.clear-data, chat.paired.storage

vi.mock("@ghostly/browser/shared/fileBytes", async (importOriginal) => ({ ...await importOriginal<object>(), removeFileBytes: vi.fn(async () => {}) }));
vi.mock("../../lib/wakePush", async (importOriginal) => ({ ...await importOriginal<object>(), pushPlatform: () => null }));

/*
 * What the page holds of its chats in memory (a chat localStorage had no room for, an engine-backed chat's session)
 * goes with Clear all data: nothing of it is written back between the clear and the reload after it.
 */

const NOW = 1_700_000_000_000;

function chat(id: string, texts: string[]): ChatSession {
  return {
    id, profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "cGVlcg", encKeyB64: "a2V5", label: "Ana", createdAt: NOW,
    messages: texts.map((text, i) => ({ id: `${id}_m${i}`, text, sender: "peer", timestamp: NOW + i })),
  };
}

/** The localStorage keys that name the chat. */
const keysOf = (id: string) => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter((key) => key.includes(id));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe("Clear all data and the chats the page holds", () => {
  it("a chat held because storage was full is not stored again when room comes before the reload", async () => {
    saveSession(chat("heron", ["hi"]));
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); });
    expect(saveSession(chat("heron", ["hi", "still there?"]))).toBe(false);
    expect(holdsUnsaved()).toBe(true);
    full.mockRestore();
    await clearAllData();
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(keysOf("heron")).toEqual([]);
    expect(holdsUnsaved()).toBe(false);
    expect(loadSession("heron")).toBeNull();
  });

  it("an engine-backed chat leaves no unread count when the page goes after the clear", async () => {
    saveSession(chat("plover", ["hi", "there"]));
    markEngineSession("plover", ["plover_m0", "plover_m1"]);
    expect(getUnreadCount(loadSession("plover")!)).toBe(2);
    await clearAllData();
    flushEngineUnreadCounts();
    expect(keysOf("plover")).toEqual([]);
  });

  it("nor does one another page deleted", () => {
    saveSession(chat("wren", ["hi"]));
    markEngineSession("wren", ["wren_m0"]);
    localStorage.removeItem(keysOf("wren")[0]!);
    flushEngineUnreadCounts();
    expect(keysOf("wren")).toEqual([]);
  });

  it("a chat still stored keeps its count", () => {
    saveSession(chat("kite", ["hi"]));
    markEngineSession("kite", ["kite_m0"]);
    flushEngineUnreadCounts();
    expect(localStorage.getItem("ghostly_unread_kite")).toBe("1");
  });
});
