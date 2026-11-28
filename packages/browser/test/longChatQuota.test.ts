import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatSession } from "../../../apps/ui/src/lib/types";
import type { LinkView, StoredMessage } from "../src/shared/types";
// covers: chat.paired.storage

/**
 * A long 1:1 chat past what the page's storage holds. The engine keeps a chat's history (IndexedDB); `localStorage`
 * stores only lightweight chat metadata (`messages: []`), scrubbing any legacy mirrored messages on first sync so
 * chat history never consumes `localStorage` quota or stalls the main thread with synchronous `JSON.stringify` /
 * `JSON.parse` passes (`platform/sync.ts`, `apps/ui/src/lib/storage.ts`).
 */
const fake = vi.hoisted(() => ({
  engine: {
    state: null as { links: LinkView[] } | null,
    messages: new Map<string, StoredMessage[]>(),
    deletedIds: new Map<string, readonly string[]>(),
    stateListeners: [] as (() => void)[],
    messageListeners: [] as ((linkId: string, messages: StoredMessage[]) => void)[],
    connect: async () => {},
    start() {},
    keepMarks() {},
    subscribe(listener: () => void) { fake.engine.stateListeners.push(listener); return () => {}; },
    onMessages(listener: (linkId: string, messages: StoredMessage[]) => void) { fake.engine.messageListeners.push(listener); return () => {}; },
    // No change tick here: every list comes whole.
    changing: () => false,
    whole: () => true,
    askWhole() {},
    linkByPeer(peer: string) { return fake.engine.state?.links.find((l) => l.peerPubKeyZ32 === peer); },
    async call() { return undefined; },
  },
}));
vi.mock("../src/platform/engine", () => ({ engine: fake.engine }));

/** localStorage with a quota, in characters, as a browser has one: a write past it throws and changes nothing. */
class QuotaStorage {
  readonly items = new Map<string, string>();
  writes: string[] = [];
  constructor(public quota: number) {}
  get used() { let n = 0; for (const [k, v] of this.items) n += k.length + v.length; return n; }
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) {
    const next = this.used - (this.items.get(key)?.length ?? -key.length) + String(value).length;
    if (next > this.quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this.items.set(key, String(value));
    this.writes.push(key);
  }
  removeItem(key: string) { this.items.delete(key); }
  clear() { this.items.clear(); }
}

const COUNT = 5_000;
const LINK = "link-1", PEER = "peer-1", SESSION = "s1", KEY = `ghostly_${SESSION}`;
const at = (i: number) => 1_700_000_000_000 + i * 60_000;
/** The engine's rows: every third mine (delivered), the rest the contact's, texts about as long as a bot's lines. */
const stored = (i: number): StoredMessage => ({
  linkId: LINK, id: i % 3 === 0 ? `me_w${i}` : `peer_w${i}`, text: `Report ${i}: the nightly run finished, every check green, nothing left to do.`,
  sender: i % 3 === 0 ? "me" : "peer", timestamp: at(i), via: "datalink", ...(i % 3 === 0 && { delivery: "delivered" as const }),
});
/** As the mirror writes a row into the session. */
const row = (m: StoredMessage): ChatMessage => ({ id: m.id, text: m.text, sender: m.sender as "me" | "peer", timestamp: m.timestamp, ...(m.delivery && { delivery: m.delivery }) });
/** A call's line: only this page keeps it (the chat adds it; the engine never had it). */
const callLine = (i: number): ChatMessage => ({ id: `call_${i}`, text: "📞 Call ended", sender: "system", timestamp: at(i) + 1, callEvent: { type: "ended", duration: 60 } } as ChatMessage);
const link = { id: LINK, peerPubKeyZ32: PEER, myPubKeyZ32: "me-1", createdAt: 1, deliveryMode: "stream", profile: "paired-chat/1" } as unknown as LinkView;
const session = (messages: ChatMessage[]): ChatSession => ({ id: SESSION, profile: "paired-chat/1", mySeedB64: "seed-1", peerPubKeyB64: PEER, encKeyB64: "enc-1", messages, createdAt: 1, deliveryMode: "stream" });

const engine = fake.engine;
let space: QuotaStorage;
let sync: typeof import("../src/platform/sync");
let storage: typeof import("../../../apps/ui/src/lib/storage");

/** This page's modules, fresh: a page (re)loaded over the same storage. */
async function page() {
  vi.resetModules();
  engine.stateListeners = [];
  engine.messageListeners = [];
  sync = await import("../src/platform/sync");
  storage = await import("../../../apps/ui/src/lib/storage");
}
/** The engine reports its state (and, with it, the chat's history). */
async function engineSpeaks() {
  sync.startSessionSync();
  engine.state = { links: [link] };
  for (const listener of engine.stateListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
}
const kept = () => JSON.parse(space.getItem(KEY)!) as ChatSession & { older?: number };

beforeEach(async () => {
  vi.useFakeTimers({ now: at(COUNT + 10) });
  const history = Array.from({ length: COUNT }, (_, i) => stored(i));
  engine.messages = new Map([[LINK, history]]);
  // The page's copy stopped at 4,000 messages: every write since failed at the quota. Three calls long ago.
  const stale = session([...history.slice(0, 4_000).map(row), callLine(10), callLine(500), callLine(3_990)].sort((a, b) => a.timestamp - b.timestamp));
  space = new QuotaStorage(0);
  space.items.set("gb-sessions-imported", "1");
  space.items.set(KEY, JSON.stringify(stale));
  space.items.set(`ghostly_read_${SESSION}`, "4003");
  // Full: a little room for small writes, none for the chat to grow.
  space.quota = space.used + 20_000;
  vi.stubGlobal("localStorage", space);
  vi.stubGlobal("window", new EventTarget());
  await page();
}, 60_000);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("a long chat past the page's storage", () => {
  it("opens whole from the engine's copy, scrubs legacy mirrored messages from localStorage, and writes nothing on new arrivals", async () => {
    await engineSpeaks();
    // Scrubbed once to metadata only: `messages: []` and zero plaintext chat history in localStorage.
    expect(space.writes).toContain(KEY);
    const small = kept();
    expect(small.messages).toEqual([]);
    expect(small.older).toBeUndefined();
    expect(space.getItem(KEY)!.length).toBeLessThan(500);
    for (const [, v] of space.items) {
      expect(v).not.toContain("Report ");
      expect(v).not.toContain("Call ended");
    }

    // The chat reads all of it in memory: 5,000 engine messages and this session's three call lines, in order.
    const whole = storage.loadSession(SESSION)!;
    expect(whole.messages).toHaveLength(COUNT + 3);
    expect(whole.messages.at(-1)!.id).toBe(stored(COUNT - 1).id);
    expect(whole.messages.filter(m => m.callEvent).map(m => m.id)).toEqual(["call_10", "call_500", "call_3990"]);
    expect(whole.messages.every((m, i, all) => i === 0 || all[i - 1].timestamp <= m.timestamp)).toBe(true);
    // The 1,000 that never reached the legacy session count as unread, as they would have.
    expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(1_000 - 333);
    storage.markSessionAsRead(SESSION);
    expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(0);

    // A new one comes: shown and counted in memory, with zero localStorage writes.
    space.writes = [];
    const next = [...engine.messages.get(LINK)!, stored(COUNT + 2)];
    engine.messages.set(LINK, next);
    for (const listener of engine.messageListeners) listener(LINK, next);
    expect(space.writes).toEqual([]);
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(COUNT + 4);
    expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(1);
    expect(kept().messages).toEqual([]);
  });

  it("after a reload, starts with metadata-only localStorage, hydrates whole from the engine, and writes nothing for it", async () => {
    await engineSpeaks();
    storage.markSessionAsRead(SESSION);
    await page();
    // Before the engine has spoken: metadata only (`messages: []`), and nothing unread.
    const first = storage.loadSession(SESSION)!;
    expect(first.messages).toEqual([]);
    expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(0);
    // Then all 5,000 engine messages hydrate in memory, with zero localStorage writes.
    space.writes = [];
    await engineSpeaks();
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(COUNT);
    expect(storage.loadSession(SESSION)!.messages.at(-1)!.id).toBe(stored(COUNT - 1).id);
    expect(space.writes).not.toContain(KEY);
  });

  it("after a reload hours later, keeps its place and time in the list: its older messages coming back are not new", async () => {
    await engineSpeaks();
    const listed = storage.loadSession(SESSION)!.lastSyncAt;
    await page();
    vi.setSystemTime(at(COUNT + 10) + 3 * 3_600_000);
    space.writes = [];
    await engineSpeaks();
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(COUNT);
    expect(storage.loadSession(SESSION)!.lastSyncAt).toBe(listed);
    expect(space.writes).not.toContain(KEY);

    // A message that is new does move it, still without writing to localStorage.
    const next = [...engine.messages.get(LINK)!, stored(COUNT + 200)];
    engine.messages.set(LINK, next);
    for (const listener of engine.messageListeners) listener(LINK, next);
    expect(storage.loadSession(SESSION)!.lastSyncAt).toBe(Date.now());
    expect(space.writes).not.toContain(KEY);
  });

  it("after a reload, the histories made whole again tell the page once for all its chats, not once each", async () => {
    // A second long chat, as the first.
    const link2 = { ...link, id: "link-2", peerPubKeyZ32: "peer-2" } as LinkView;
    engine.messages.set(link2.id, engine.messages.get(LINK)!.map((m) => ({ ...m, linkId: link2.id })));
    space.quota = Infinity;
    space.items.set("ghostly_s2", JSON.stringify({ ...JSON.parse(space.getItem(KEY)!), id: "s2", peerPubKeyB64: "peer-2", mySeedB64: "seed-2" }));
    const speak = async () => {
      sync.startSessionSync();
      engine.state = { links: [link, link2] };
      for (const listener of engine.stateListeners) listener();
      // As the engine posts them: one chat's history at a time.
      for (const [id, messages] of engine.messages) for (const listener of engine.messageListeners) listener(id, messages);
    };
    await speak();
    await vi.advanceTimersByTimeAsync(100);
    await page();
    let told = 0;
    window.addEventListener("session-updated", () => told++);
    await speak();
    expect(told).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    // Once, so the open chat reads the hydrated messages it now has.
    expect(told).toBe(1);
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(COUNT);
    expect(storage.loadSession("s2")!.messages).toHaveLength(COUNT);
    expect(kept().messages).toEqual([]);
  });

  it("two pages over one storage (the extension's) settle: once scrubbed, neither writes the chat again", async () => {
    await engineSpeaks();
    const first = { sync, storage };
    await page();
    await engineSpeaks();
    space.writes = [];
    // Both pages hear the engine's state again, and a list one of them has not caught up with yet.
    for (const listener of engine.stateListeners) listener();
    const behind = engine.messages.get(LINK)!.slice(0, -1);
    for (const listener of engine.messageListeners) listener(LINK, behind);
    await vi.advanceTimersByTimeAsync(0);
    expect(space.writes).not.toContain(KEY);
    expect(first.storage.loadSession(SESSION)!.messages).toHaveLength(COUNT + 3);
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(COUNT);
  });

  it("gives the chat list the same session while nothing changed (the sync's reconcile tells an unchanged list by them)", async () => {
    await engineSpeaks();
    const cache: import("../../../apps/ui/src/lib/storage").SessionCache = new Map();
    const first = storage.listSessions(cache)[0];
    expect(first.messages).toHaveLength(COUNT + 3);
    expect(storage.listSessions(cache)[0]).toBe(first);
  });

  it("deleting a message of a session read on a partial page keeps the unread count right once the whole history arrives", async () => {
    // Seed a session with only engine messages so the read mark matches the engine's 5,000 rows.
    const cleanHistory = engine.messages.get(LINK)!;
    space.items.set(KEY, JSON.stringify(session([])));
    await page();
    await engineSpeaks();
    storage.markSessionAsRead(SESSION);
    expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(0);

    // Reload onto an extension-style partial page (`whole() === false`).
    await page();
    let isWhole = false;
    engine.whole = () => isWhole;
    engine.messages.set(LINK, cleanHistory.slice(-400));
    try {
      sync.startSessionSync();
      engine.state = { links: [link] };
      for (const listener of engine.stateListeners) listener();
      await vi.advanceTimersByTimeAsync(50);

      expect(storage.loadSession(SESSION)!.older).toBe(COUNT - 400);
      storage.deleteMessage(SESSION, stored(COUNT - 2).id);
      expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(0);

      // Now the whole history arrives.
      isWhole = true;
      engine.messages.set(LINK, cleanHistory);
      for (const listener of engine.messageListeners) listener(LINK, cleanHistory);
      await vi.advanceTimersByTimeAsync(50);
      const all = storage.loadSession(SESSION)!.messages;
      expect(all).toHaveLength(COUNT - 1);
      expect(all.some(m => m.id === stored(COUNT - 2).id)).toBe(false);
      expect(storage.getUnreadCount(storage.listSessions()[0])).toBe(0);
    } finally {
      engine.whole = () => true;
    }
  });

  it("keeps a chat the engine does not keep (a compatibility chat before its link) whole", async () => {
    // No link for it: nothing says the engine has these, so none of them leaves the session.
    engine.messages = new Map();
    sync.startSessionSync();
    engine.state = { links: [] };
    for (const listener of engine.stateListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(kept().messages.length).toBe(4_003);
    expect(storage.loadSession(SESSION)!.messages).toHaveLength(4_003);
  });
});

describe("legacy localStorage mirrors scrub cleanly without losing any engine message", () => {
  /** A small seeded generator: the same cases every run. */
  const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  /** Every id the engine holds for the chat. */
  let engineTruth: Set<string>;
  const engineRows = () => engine.messages.get(LINK) ?? [];
  /** Engine ids missing from `loadSession(SESSION)` once its page has heard the engine. */
  const unseenEngine = () => {
    const shown = new Set(storage.loadSession(SESSION)!.messages.map(m => m.id));
    return [...engineTruth].filter(id => !shown.has(id));
  };

  /**
   * A legacy session stored in localStorage alongside the engine's IndexedDB history: incoming texts, my delivered
   * texts, outgoing files (`me_file*`), contact-request greetings (`me_contact_*`), and page-only call lines.
   */
  function scenario(next: () => number, size: number) {
    const engineList: StoredMessage[] = [];
    const rows: ChatMessage[] = [];
    for (let i = 0; i < size; i++) {
      const kind = next();
      if (kind < 0.65) {
        const m = stored(i);
        engineList.push(m);
        if (next() < 0.8) rows.push(row(m));
      } else if (kind < 0.8) {
        const m: StoredMessage = { ...stored(i), id: `me_file${i}`, sender: "me", delivery: undefined, file: { id: `f${i}`, name: "a.pdf", size: 1, mime: "application/pdf" } } as StoredMessage;
        engineList.push(m);
        rows.push({ id: m.id, text: m.text, sender: "me", timestamp: m.timestamp });
      } else if (kind < 0.88) {
        const m: StoredMessage = { ...stored(i), id: `me_contact_${i}`, sender: "me", delivery: undefined } as StoredMessage;
        engineList.push(m);
      } else {
        rows.push(callLine(i));
      }
    }
    engine.messages = new Map([[LINK, engineList]]);
    space.items.set(KEY, JSON.stringify(session(rows.sort((a, b) => a.timestamp - b.timestamp))));
    space.quota = Infinity;
    engineTruth = new Set(engineList.map(m => m.id));
  }

  it("preserves every engine message through live arrivals, call lines, and reloads while scrubbing localStorage", { timeout: 60_000 }, async () => {
    for (let run = 0; run < 12; run++) {
      const next = random(run + 1);
      await page();
      scenario(next, 150 + Math.floor(next() * 900));
      for (let step = 0; step < 8; step++) {
        const what = next();
        if (what < 0.35) {
          await engineSpeaks();
          expect(kept().messages, `run ${run}, step ${step}`).toEqual([]);
        } else if (what < 0.55) {
          const list = [...engineRows()];
          const from = list.length + 10_000 + step * 50;
          for (let k = 0; k < 1 + Math.floor(next() * 40); k++) { const m = stored(from + k); list.push(m); engineTruth.add(m.id); }
          engine.messages.set(LINK, list);
          for (const listener of engine.messageListeners) listener(LINK, list);
        } else if (what < 0.75) {
          const line = { ...callLine(Math.floor(next() * 12_000)), id: `call_new${run}_${step}` };
          storage.addMessage(SESSION, line);
        } else if (what < 0.9) await page();
        else { await page(); await engineSpeaks(); await page(); }
      }
      // Heard by a fresh page, the chat shows every engine message and keeps zero messages in localStorage.
      await page();
      await engineSpeaks();
      expect(unseenEngine(), `run ${run}`).toEqual([]);
      expect(kept().messages, `run ${run}`).toEqual([]);
      expect(space.getItem(KEY)!).not.toContain("Report ");
    }
  });

  it("a 5,000-row legacy session is scrubbed to metadata on first open, reclaiming localStorage quota without losing engine rows", async () => {
    const next = random(42);
    scenario(next, 5_000);
    const beforeChars = space.getItem(KEY)!.length;
    expect(beforeChars).toBeGreaterThan(300_000);
    await engineSpeaks();
    expect(kept().messages).toEqual([]);
    expect(space.getItem(KEY)!.length).toBeLessThan(500);
    expect(unseenEngine()).toEqual([]);

    // After a reload, zero localStorage writes occur and every engine row hydrates cleanly.
    await page();
    space.writes = [];
    await engineSpeaks();
    expect(space.writes).not.toContain(KEY);
    expect(unseenEngine()).toEqual([]);
  });

  it("a change to an older message is a new row, so its bubble is drawn again, with zero localStorage writes", async () => {
    await engineSpeaks();
    space.writes = [];
    const older = stored(10);
    const drawn = storage.loadSession(SESSION)!.messages.find(m => m.id === older.id)!;
    const list = engine.messages.get(LINK)!.map(m => m.id === older.id ? { ...m, reactions: { peer: { e: "❤️", n: 1, at: 5 } } } : m);
    engine.messages.set(LINK, list);
    for (const listener of engine.messageListeners) listener(LINK, list);
    expect(space.writes).toEqual([]);
    const now = storage.loadSession(SESSION)!.messages.find(m => m.id === older.id)!;
    expect(now.reactions).toEqual({ peer: { e: "❤️", n: 1, at: 5 } });
    // The row the bubble was drawn from is as it was: comparing the two, the bubble sees the change.
    expect(drawn.reactions).toBeUndefined();
  });
});
