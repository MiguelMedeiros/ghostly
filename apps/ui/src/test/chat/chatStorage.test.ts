import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { addMessages, getLastReadCount, loadSession, markSessionAsRead, saveSession } from "../../lib/storage";
import type { ChatMessage, ChatSession } from "../../lib/types";

// covers: chat.scroll, chat.paired.receipts
describe("a message arriving in a long chat", () => {
  /*
   * A message arriving in a long chat (`addMessages`, as the session mirror calls it with the session it holds): it comes
   * after every message the chat has, so nothing is sorted again and nothing is looked for among the read ones. Sorting the
   * whole history and scanning it for a late row was a pass over every message of the chat per arrival.
   */

  const PEER = "peer".padEnd(52, "p");
  const T = 1_700_000_000_000;
  const COUNT = 5_000;
  const theirs = (i: number, at = T + i * 1000): ChatMessage => ({ id: `peer_${i}`, sender: "peer", text: `message ${i}`, timestamp: at });

  function longChat(): ChatSession {
    const session: ChatSession = { id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: Array.from({ length: COUNT }, (_, i) => theirs(i)), createdAt: T - 1000 };
    saveSession(session);
    markSessionAsRead("chat-1");
    return loadSession("chat-1")!;
  }

  /** Whole-history passes: sorts and searches over arrays as long as the chat. */
  function passes() {
    const counted = { sorts: 0, finds: 0 };
    const { sort, findIndex } = Array.prototype;
    vi.spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare) { if (this.length >= COUNT) counted.sorts++; return sort.call(this, compare); });
    vi.spyOn(Array.prototype, "findIndex").mockImplementation(function (this: unknown[], predicate, self) { if (this.length >= COUNT) counted.finds++; return findIndex.call(this, predicate, self); });
    return counted;
  }

  afterEach(() => { vi.restoreAllMocks(); });

  it("is put after the others without sorting them or looking among the read ones", () => {
    const held = longChat();
    const counted = passes();
    const updated = addMessages("chat-1", [theirs(COUNT), theirs(COUNT + 1)], false, held)!;
    vi.restoreAllMocks();
    expect(counted).toEqual({ sorts: 0, finds: 0 });
    expect(updated.messages.slice(-3).map((m) => m.id)).toEqual([`peer_${COUNT - 1}`, `peer_${COUNT}`, `peer_${COUNT + 1}`]);
    // Unread: the two new ones, after every one read.
    expect(getLastReadCount("chat-1")).toBe(COUNT);
    expect(loadSession("chat-1")!.messages).toHaveLength(COUNT + 2);
  });

  it("is told new from the ids that came, not from a set of every id the chat holds", () => {
    const held = longChat();
    const add = vi.spyOn(Set.prototype, "add");
    addMessages("chat-1", [theirs(COUNT)], false, held);
    const added = add.mock.calls.length;
    vi.restoreAllMocks();
    // It was the chat's 5,000 ids, one by one, for one row.
    expect(added).toBeLessThan(10);
    expect(loadSession("chat-1")!.messages).toHaveLength(COUNT + 1);
  });

  it("one that was held up on its way still sorts in among the read ones, and the unread count starts from it", () => {
    const held = longChat();
    const late = theirs(COUNT, T + 10.5 * 1000);
    const updated = addMessages("chat-1", [late], false, held)!;
    expect(updated.messages[11]!.id).toBe(`peer_${COUNT}`);
    expect(getLastReadCount("chat-1")).toBe(11);
  });

  it("one the chat has already, or deleted here, is not added again", () => {
    const held = longChat();
    saveSession({ ...held, deletedIds: [`peer_${COUNT}`] });
    const updated = addMessages("chat-1", [theirs(COUNT), theirs(COUNT - 1), theirs(COUNT + 1), theirs(COUNT + 1)])!;
    expect(updated.messages.slice(-2).map((m) => m.id)).toEqual([`peer_${COUNT - 1}`, `peer_${COUNT + 1}`]);
    expect(updated.messages).toHaveLength(COUNT + 1);
  });
});

// covers: chat.paired.storage
describe("a contact who rings and hangs up over and over", () => {
  /*
   * A contact who rang and hung up over and over adds two page-only lines per call ("Incoming audio call", "Missed
   * audio call") to the in-memory session. An engine-backed chat stores `messages: []` in localStorage, and in memory
   * caps call lines at `CALL_LINES`, dropping older ones and keeping the unread count right.
   */

  const NOW = 1_800_000_000_000;
  const N = 1_000;
  const CALLS = 500;

  const storage = () => import("../../lib/storage");

  /** One ring from the chat's contact, missed. */
  async function ring(call: number) {
    const { addMessage } = await storage();
    const at = NOW + N + call * 10;
    addMessage("chat", { id: `system_call_call_received_${at}`, text: "Incoming audio call", sender: "system", timestamp: at, callEvent: { type: "call_received", hasVideo: false } });
    addMessage("chat", { id: `system_call_call_missed_${at}`, text: "Missed audio call", sender: "system", timestamp: at + 1, callEvent: { type: "call_missed", hasVideo: false } });
  }

  /** A paired chat of N messages the engine keeps, read, then CALLS rings from its contact. */
  async function rungChat() {
    const { saveSession, setEngineMessages, markSessionAsRead } = await storage();
    const messages: ChatMessage[] = Array.from({ length: N }, (_, i) => ({ id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i }));
    const session: ChatSession = { id: "chat", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages, createdAt: NOW };
    setEngineMessages("chat", new Set(messages.map((m) => m.id)));
    saveSession(session);
    markSessionAsRead("chat");
    for (let call = 0; call < CALLS; call++) await ring(call);
    return messages;
  }

  const storedRows = () => (JSON.parse(localStorage.getItem("ghostly_chat")!) as ChatSession).messages;

  it("keeps zero engine messages in localStorage and caps stored and in-memory call lines at CALL_LINES", async () => {
    const { CALL_LINES, loadSession } = await storage();
    await rungChat();
    expect(localStorage.getItem("ghostly_chat")!).not.toContain("message ");
    expect(storedRows()).toHaveLength(CALL_LINES);
    // The latest call lines stay in both the stored copy and the in-memory chat.
    const lines = loadSession("chat")!.messages.filter((m) => m.callEvent);
    expect(lines).toHaveLength(CALL_LINES);
    expect(lines[lines.length - 1]!.id).toBe(`system_call_call_missed_${NOW + N + (CALLS - 1) * 10}`);
    expect(storedRows()).toEqual(lines);
    // Every message the engine keeps is still in the chat.
    expect(loadSession("chat")!.messages.filter((m) => !m.callEvent)).toHaveLength(N);
  });

  it("counts as unread the missed calls the chat still shows, and the next message after a reload", async () => {
    const { CALL_LINES, getUnreadCount, loadSession, markSessionAsRead } = await storage();
    const messages = await rungChat();
    expect(getUnreadCount(loadSession("chat")!)).toBe(CALL_LINES / 2);
    markSessionAsRead("chat");
    // One more: the oldest lines, read, make room for its two.
    await ring(CALLS);
    expect(getUnreadCount(loadSession("chat")!)).toBe(1);

    // The page reloads: its stored call lines keep the missed-call unread count before and after engine hydration.
    vi.resetModules();
    const again = await storage();
    again.setEngineMessages("chat", new Set([...messages.map((m) => m.id), "peer_new"]));
    expect(again.getUnreadCount(again.loadSession("chat")!)).toBe(1);
    again.addMessages("chat", messages, true);
    expect(again.getUnreadCount(again.loadSession("chat")!)).toBe(1);
    again.addMessage("chat", { id: "peer_new", text: "there?", sender: "peer", timestamp: NOW + N + (CALLS + 1) * 10 });
    expect(again.getUnreadCount(again.loadSession("chat")!)).toBe(2);
  });

  /*
   * With every tab closed, the extension's peer keeps a call it rang and that was missed (attentionNotices.ts
   * `keepUnheardMissedCall`): it holds the chat's stored record alone, not the engine's rows, which it counts nothing by.
   */
  it("missed with no tab open, the burst is one line, which the tab that opens next shows last and unread", async () => {
    vi.resetModules();
    const lib = await storage();
    const messages: ChatMessage[] = Array.from({ length: N }, (_, i) => ({ id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i }));
    lib.setEngineMessages("chat", new Set(messages.map((m) => m.id)));
    lib.saveSession({ id: "chat", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages, createdAt: NOW });
    lib.markSessionAsRead("chat");
    expect(storedRows()).toEqual([]);

    vi.resetModules();
    const peer = await storage();
    const missed = (at: number): ChatMessage => ({ id: `system_call_call_missed_${at}`, text: "Missed audio call", sender: "system", timestamp: at + 1, callEvent: { type: "call_missed", hasVideo: false } });
    for (const at of [NOW + N, NOW + N + 30_000]) peer.addMissedCall("chat", missed(at), { recordOnly: { newestAt: NOW + N - 1 } });
    expect(storedRows().map((m) => [m.text, m.callEvent?.count])).toEqual([["2 missed audio calls", 2]]);

    vi.resetModules();
    const tab = await storage();
    tab.setEngineMessages("chat", new Set(messages.map((m) => m.id)));
    tab.addMessages("chat", messages, true);
    const shown = tab.loadSession("chat")!;
    expect(shown.messages).toHaveLength(N + 1);
    expect(shown.messages[N]!.text).toBe("2 missed audio calls");
    expect(tab.getUnreadCount(shown)).toBe(2);
  });
});

// covers: chat.paired.storage
describe("a long chat read back after a message came", () => {
  /*
   * An engine-backed chat stores `messages: []` in localStorage and holds its hydrated history in memory: message
   * arrivals perform zero `localStorage.setItem` calls and zero older-row merges, while metadata updates written by
   * another tab (`deletedIds`, `label`) reconcile cleanly into the in-memory session.
   */

  const NOW = 1_800_000_000_000;
  const N = 3_000;
  const storage = () => import("../../lib/storage");

  /** A paired chat of N messages the engine keeps, stored by this page, and a message that came. */
  async function longChat() {
    const { addMessage, saveSession, setEngineMessages } = await storage();
    const history: ChatMessage[] = Array.from({ length: N }, (_, i) => ({ id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i }));
    setEngineMessages("chat", new Set([...history.map((m) => m.id), "peer_new"]));
    saveSession({ id: "chat", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages: history, createdAt: NOW });
    const writeSpy = vi.spyOn(localStorage, "setItem");
    try {
      addMessage("chat", { id: "peer_new", text: "back?", sender: "peer", timestamp: NOW + N });
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
    return history;
  }

  /** Counts each look at the id of an older row during `loadSession`. */
  function watchOlder(history: ChatMessage[], skipTail: number) {
    let looks = 0;
    for (const row of history.slice(0, history.length - skipTail)) {
      const id = row.id;
      Object.defineProperty(row, "id", { enumerable: true, get: () => (looks++, id) });
    }
    return () => looks;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("keeps messages out of localStorage and returns the whole in-memory session without scanning older rows", async () => {
    const { loadSession } = await storage();
    const history = await longChat();
    const stored = JSON.parse(localStorage.getItem("ghostly_chat")!) as ChatSession;
    expect(stored.messages).toEqual([]);
    const looks = watchOlder(history, 1);
    const chat = loadSession("chat")!;
    expect(looks()).toBe(0);
    expect(chat.older).toBeUndefined();
    expect(chat.messages).toHaveLength(N + 1);
    expect(chat.messages.map((m) => m.id)).toEqual([...history.map((m) => m.id), "peer_new"]);
  });

  it("leaves out an older row deleted since, here or by another page of the app", async () => {
    const { loadSession } = await storage();
    await longChat();
    // Another page deleted one: its stored metadata names it, this page's in-memory rows filter it out.
    const raw = JSON.parse(localStorage.getItem("ghostly_chat")!) as ChatSession;
    localStorage.setItem("ghostly_chat", JSON.stringify({ ...raw, deletedIds: ["peer_5"] }));
    const chat = loadSession("chat")!;
    expect(chat.messages).toHaveLength(N);
    expect(chat.messages.some((m) => m.id === "peer_5")).toBe(false);
    expect(chat.messages[chat.messages.length - 1]!.id).toBe("peer_new");
  });

  it("reconciles metadata renamed by another page while keeping every in-memory message", async () => {
    const { loadSession } = await storage();
    await longChat();
    const raw = JSON.parse(localStorage.getItem("ghostly_chat")!) as ChatSession;
    localStorage.setItem("ghostly_chat", JSON.stringify({ ...raw, label: "Team room" }));
    const chat = loadSession("chat")!;
    expect(chat.label).toBe("Team room");
    expect(chat.messages).toHaveLength(N + 1);
  });
});

// covers: chat.paired.storage
describe("a long open chat read back after one of its rows changed", () => {
  /*
   * The open chat reads its list through the page's one cache after every save. Engine-backed updates replace only the
   * changed row in memory with zero localStorage writes or JSON parses, preserving object identity for every unchanged
   * row; standalone sessions parsed from localStorage likewise preserve unchanged row identity (`keepRows`).
   */

  const NOW = 1_800_000_000_000;
  const N = 3_000;
  const storage = () => import("../../lib/storage");

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  /** A paired chat of N messages the engine keeps, stored and read back as the open chat does. */
  async function openChat() {
    const lib = await storage();
    const history: ChatMessage[] = Array.from({ length: N }, (_, i) => ({ id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i }));
    lib.setEngineMessages("chat", new Set(history.map((m) => m.id)));
    lib.saveSession({ id: "chat", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages: history, createdAt: NOW });
    return { ...lib, shown: lib.loadShownSession("chat")! };
  }

  async function change(at: number, row: (m: ChatMessage) => ChatMessage, note?: Partial<ChatSession>) {
    const { saveSession, forgetShownSession, loadShownSession, sharedRows, sharedTail, shown } = { ...(await openChat()), ...(await import("../../lib/chatRows")) };
    const messages = shown.messages.slice();
    messages[at] = row(messages[at]!);
    saveSession({ ...shown, ...note, messages });
    forgetShownSession("chat");
    const after = loadShownSession("chat")!;
    return { before: shown.messages, after: after.messages, same: sharedRows(shown.messages, after.messages), tail: sharedTail(shown.messages, after.messages) };
  }

  it("keeps every other row's object after a reaction on an old message and the chat list's note of it", async () => {
    const { before, after, same, tail } = await change(5, (m) => ({ ...m, reactions: { peer: { e: "👍", n: 1, at: NOW } } }), { lastSyncAt: NOW + N });
    expect(after).toHaveLength(N);
    expect(after[5]!.reactions).toBeDefined();
    expect(same).toBe(5);
    expect(tail).toBe(N - 6);
    expect(after[N - 1]).toBe(before[N - 1]);
  });

  it("keeps every other row's object after a delivery mark on a recent message", async () => {
    const { after, same, tail } = await change(N - 3, (m) => ({ ...m, delivery: "delivered" }));
    expect(after[N - 3]!.delivery).toBe("delivered");
    expect(same).toBe(N - 3);
    expect(tail).toBe(2);
  });

  it("in standalone localStorage mode, hands out a new object for a stored row changed in place", async () => {
    const lib = await storage();
    const { sharedTail } = await import("../../lib/chatRows");
    const count = 50;
    const history: ChatMessage[] = Array.from({ length: count }, (_, i) => ({ id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i }));
    lib.saveSession({ id: "standalone", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages: history, createdAt: NOW });
    const shown = lib.loadShownSession("standalone")!;
    const before = shown.messages.slice();
    const mutated = shown.messages.slice();
    mutated[count - 3] = Object.assign(mutated[count - 3]!, { delivery: "delivered" as const });
    lib.saveSession({ ...shown, messages: mutated });
    lib.forgetShownSession("standalone");
    const after = lib.loadShownSession("standalone")!.messages;
    expect(after[count - 3]!.delivery).toBe("delivered");
    expect(after[count - 3]).not.toBe(before[count - 3]);
    expect(sharedTail(before, after)).toBe(2);
  });
});

// covers: chat.paired.storage
describe("a long chat whose last rows are heavy", () => {
  /*
   * A paired chat with 25 KB link thumbnails or 20x-edited messages keeps zero messages in localStorage (`messages: []`,
   * under 300 characters), performs zero localStorage writes on message arrivals, leaks zero plaintext message text or
   * thumbnails to localStorage, and still holds every thumbnail and edit in memory.
   */

  const NOW = 1_800_000_000_000;
  const N = 5_000;
  const THUMB = `data:image/jpeg;base64,/9j/${"A".repeat(25_200)}`;

  const storage = () => import("../../lib/storage");

  function rows(kind: "links" | "edits"): ChatMessage[] {
    return Array.from({ length: N }, (_, i) => {
      const m: ChatMessage = { id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i };
      if (kind === "links" && i % 5 === 1) m.preview = { u: `https://news.example/${i}`, t: `Story ${i}`, s: "News", i: THUMB };
      if (kind === "edits" && i % 8 === 1) {
        const version = (k: number) => `Working on #${i}: ${"step ".repeat(240)}${k}`;
        m.text = version(20);
        m.edit = { seq: 20, at: NOW + i + 1, history: Array.from({ length: 19 }, (_, k) => ({ at: NOW + i, text: version(k + 1) })) };
      }
      return m;
    });
  }

  const storedRaw = () => localStorage.getItem("ghostly_chat")!;

  async function arrival(kind: "links" | "edits") {
    const { addMessage, saveSession, setEngineMessages } = await storage();
    const history = rows(kind);
    const session: ChatSession = { id: "chat", profile: "paired-chat/1", mySeedB64: "seed", peerPubKeyB64: "p".repeat(52), encKeyB64: "enc", messages: history, createdAt: NOW };
    setEngineMessages("chat", new Set([...history.map((m) => m.id), "peer_new"]));
    saveSession(session);
    const writeSpy = vi.spyOn(localStorage, "setItem");
    try {
      addMessage("chat", { id: "peer_new", text: "back?", sender: "peer", timestamp: NOW + N });
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
    return history;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it.each(["links", "edits"] as const)("stores metadata only in localStorage while keeping every heavy row in memory (%s)", async (kind) => {
    const { loadSession } = await storage();
    const history = await arrival(kind);
    expect(storedRaw().length).toBeLessThan(300);
    expect(storedRaw()).not.toContain("message ");
    expect(storedRaw()).not.toContain("Working on ");
    expect(storedRaw()).not.toContain("data:image/jpeg");
    const stored = JSON.parse(storedRaw()) as ChatSession;
    expect(stored.messages).toEqual([]);
    expect(stored.older).toBeUndefined();
    // This page's chat has every row, heavy parts included.
    const chat = loadSession("chat")!;
    expect(chat.messages).toHaveLength(N + 1);
    expect(chat.messages.slice(0, N)).toEqual(history);
    expect(chat.messages[N]!.id).toBe("peer_new");
  });

  it("shows the thumbnails again once the engine's history is back after a reload", async () => {
    const history = await arrival("links");
    vi.resetModules();
    const again = await storage();
    again.setEngineMessages("chat", new Set([...history.map((m) => m.id), "peer_new"]));
    expect(again.loadSession("chat")!.messages).toEqual([]);
    again.addMessages("chat", [...history, { id: "peer_new", text: "back?", sender: "peer", timestamp: NOW + N }], true, undefined, true);
    const chat = again.loadSession("chat")!;
    expect(chat.messages).toHaveLength(N + 1);
    expect(chat.messages.filter((m) => m.preview?.i === THUMB)).toHaveLength(N / 5);
    expect(storedRaw().length).toBeLessThan(300);
  });
});
