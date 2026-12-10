import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatSession } from "../../../apps/ui/src/lib/types";
import type { LinkView, StoredMessage } from "../src/shared/types";
// covers: chat.paired.storage

/**
 * Many chats with long histories under a tight localStorage quota: engine-backed chats keep only lightweight session
 * metadata (`messages: []`) in localStorage, while all chat history lives in the engine (IndexedDB) and in memory.
 * Incoming long messages never write to localStorage or hit `QuotaExceededError`, and every chat hydrates whole from
 * the engine after a reload.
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
  constructor(public quota: number) {}
  get used() { let n = 0; for (const [k, v] of this.items) n += k.length + v.length; return n; }
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) {
    const next = this.used - (this.items.get(key)?.length ?? -key.length) + String(value).length;
    if (next > this.quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this.items.set(key, String(value));
  }
  removeItem(key: string) { this.items.delete(key); }
  clear() { this.items.clear(); }
}

const CHATS = 6, HISTORY = 300;
const at = (i: number) => 1_700_000_000_000 + i * 60_000;
const linkOf = (c: number) => ({ id: `link-${c}`, peerPubKeyZ32: `peer-${c}`, myPubKeyZ32: "me-1", createdAt: 1, deliveryMode: "stream", profile: "paired-chat/1" }) as unknown as LinkView;
const text = (c: number, i: number): StoredMessage => ({ linkId: `link-${c}`, id: `peer_c${c}_${i}`, text: `Chat ${c}, text ${i}: the nightly run finished, every check green 👻`, sender: "peer", timestamp: at(i) + c, via: "datalink" });
/** Longer than the room left: it fits only once room is made. */
const long = (c: number, i: number): StoredMessage => ({ ...text(c, i), text: `A long one: ${"lorem ipsum ".repeat(200)}` });
const historyOf = (c: number) => Array.from({ length: HISTORY }, (_, i) => text(c, i));
const sessionOf = (c: number): ChatSession => ({ id: `s${c}`, profile: "paired-chat/1", mySeedB64: `seed-${c}`, peerPubKeyB64: `peer-${c}`, encKeyB64: "enc", messages: [], createdAt: c, deliveryMode: "stream" });
/** A call's line: only this page keeps it, so no room is ever made by dropping it. */
const callLine: ChatMessage = { id: "call_1", text: "📞 Call ended", sender: "system", timestamp: at(3) + 1, callEvent: { type: "ended", duration: 60 } } as ChatMessage;

const engine = fake.engine;
let space: QuotaStorage;
let sync: typeof import("../src/platform/sync");
let storage: typeof import("../../../apps/ui/src/lib/storage");

async function page() {
  vi.resetModules();
  engine.stateListeners = [];
  engine.messageListeners = [];
  sync = await import("../src/platform/sync");
  storage = await import("../../../apps/ui/src/lib/storage");
}
async function engineSpeaks() {
  sync.startSessionSync();
  engine.state = { links: Array.from({ length: CHATS }, (_, c) => linkOf(c)) };
  for (const listener of engine.stateListeners) listener();
  for (const [id, messages] of engine.messages) for (const listener of engine.messageListeners) listener(id, messages);
  await vi.advanceTimersByTimeAsync(100);
}
function comes(c: number, list: StoredMessage[]) {
  engine.messages.set(`link-${c}`, list);
  for (const listener of engine.messageListeners) listener(`link-${c}`, list);
}
const kept = (c: number) => JSON.parse(space.getItem(`ghostly_s${c}`)!) as ChatSession;

beforeEach(async () => {
  vi.useFakeTimers({ now: at(HISTORY + 10) });
  engine.messages = new Map(Array.from({ length: CHATS }, (_, c) => [`link-${c}`, historyOf(c)]));
  space = new QuotaStorage(Infinity);
  space.items.set("gb-sessions-imported", "1");
  vi.stubGlobal("localStorage", space);
  vi.stubGlobal("window", new EventTarget());
  await page();
  for (let c = 0; c < CHATS; c++) storage.saveSession({ ...sessionOf(c), messages: c === 0 ? [callLine] : [] });
  await engineSpeaks();
  // Every chat stores only lightweight metadata plus its own call lines (`call_1` on s0), using under 2,500 chars total.
  expect(kept(0).messages.map((m) => m.id)).toEqual(["call_1"]);
  for (let c = 1; c < CHATS; c++) expect(kept(c).messages).toEqual([]);
  expect(space.used).toBeLessThan(2_500);
  space.quota = space.used + 50;
}, 60_000);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the page's storage under a tight quota across many chats", () => {
  it("receives long messages in memory with zero localStorage writes, keeps call lines, and hydrates whole after a reload", async () => {
    const last = HISTORY + 5;
    const writeSpy = vi.spyOn(space, "setItem");
    try {
      comes(5, [...historyOf(5), long(5, last)]);
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
    expect(storage.holdsUnsaved()).toBe(false);
    expect(kept(5).messages).toEqual([]);
    expect(kept(0).messages.some((m) => m.id === "call_1")).toBe(true);
    expect(storage.loadSession("s5")!.messages.at(-1)!.id).toBe(`peer_c5_${last}`);
    // The call's line, which only the page keeps, stays alongside all 300 engine messages.
    expect(storage.loadSession("s0")!.messages).toHaveLength(HISTORY + 1);
    expect(storage.loadSession("s0")!.messages.some((m) => m.id === "call_1")).toBe(true);

    // After a reload, both the engine's messages and the page-only call line are present (`HISTORY + 1`).
    await page();
    await engineSpeaks();
    const hydrated5 = storage.listSessions().find((s) => s.id === "s5")!;
    expect(hydrated5.messages.at(-1)!.id).toBe(`peer_c5_${last}`);
    expect(storage.getUnreadCount(hydrated5)).toBeGreaterThan(0);
    expect(storage.loadSession("s0")!.messages).toHaveLength(HISTORY + 1);
    expect(storage.loadSession("s0")!.messages.some((m) => m.id === "call_1")).toBe(true);
  });

  it("handles back-to-back long messages across multiple chats with zero localStorage writes", async () => {
    const writeSpy = vi.spyOn(space, "setItem");
    try {
      comes(5, [...historyOf(5), long(5, HISTORY + 5)]);
      comes(0, [...historyOf(0), long(0, HISTORY + 6)]);
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
    expect(storage.holdsUnsaved()).toBe(false);
    expect(kept(0).messages.map((m) => m.id)).toEqual(["call_1"]);
    expect(kept(5).messages).toEqual([]);
    expect(storage.loadSession("s0")!.messages.at(-1)!.id).toBe(`peer_c0_${HISTORY + 6}`);
    expect(storage.loadSession("s5")!.messages.at(-1)!.id).toBe(`peer_c5_${HISTORY + 5}`);
  });
});
