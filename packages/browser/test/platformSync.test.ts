import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSession } from "../../../apps/ui/src/lib/types";
import type { LinkView, StoredMessage } from "../src/shared/types";
// covers: chats.created-marker, chat.paired.join-notice, chat.paired.delete-message, chat.paired.storage, chat.paired.nickname-sync, chat.edit, chat.order

/**
 * Keeping the UI's localStorage sessions and the peer's links in step. The page
 * globals are in-memory stand-ins and the peer connection is a recorder.
 */
const fake = vi.hoisted(() => ({
  engine: {
    state: null as { links: LinkView[] } | null,
    messages: new Map<string, StoredMessage[]>(),
    deletedIds: new Map<string, readonly string[]>(),
    calls: [] as [string, unknown][],
    answers: {} as Record<string, unknown>,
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
    async call(method: string, params?: unknown) {
      fake.engine.calls.push([method, params]);
      const answer = fake.engine.answers[method];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  },
}));
vi.mock("../src/platform/engine", () => ({ engine: fake.engine }));

class MemoryStorage {
  private readonly items = new Map<string, string>();
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
  removeItem(key: string) { this.items.delete(key); }
  clear() { this.items.clear(); }
}

// Loaded once up front: each test re-evaluates these modules, and transforming them inside a hook can outlast its timeout.
await import("../src/platform/sync");
const engine = fake.engine;
const recordCall = engine.call;
let sync: typeof import("../src/platform/sync");
let storage: typeof import("../../../apps/ui/src/lib/storage");
let changes: number;

beforeEach(async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.resetModules();
  vi.stubGlobal("localStorage", new MemoryStorage());
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  changes = 0;
  page.addEventListener("session-updated", () => changes++);
  Object.assign(engine, { state: null, messages: new Map(), calls: [], answers: {}, stateListeners: [], messageListeners: [], call: recordCall });
  sync = await import("../src/platform/sync");
  storage = await import("../../../apps/ui/src/lib/storage");
}, 60_000);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const link = (over: Partial<LinkView> = {}) => ({ id: "link-1", peerPubKeyZ32: "peer-1", myPubKeyZ32: "me-1", createdAt: 1_000_000, deliveryMode: "stream", ...over }) as LinkView;
const session = (over: Partial<ChatSession> = {}): ChatSession => ({ id: "s1", mySeedB64: "seed-1", peerPubKeyB64: "peer-1", encKeyB64: "enc-1", messages: [], createdAt: 1, deliveryMode: "stream", ...over });
const message = (over: Partial<StoredMessage>) => ({ linkId: "link-1", id: "m", text: "hi", sender: "peer", timestamp: 10, via: "datalink", ...over }) as StoredMessage;
const imported = () => localStorage.setItem("gb-sessions-imported", "1");
/** Starts syncing and lets the peer report `links`. */
async function start(links: LinkView[]) {
  sync.startSessionSync();
  engine.state = { links };
  for (const listener of engine.stateListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
}

describe("the first run", () => {
  it("imports the peer's links as chats once, keeping labels and invite codes, skipping chats it already has", async () => {
    storage.saveSession(session({ id: "known", mySeedB64: "seed-k", peerPubKeyB64: "peer-k" }));
    engine.answers.exportLinks = [
      { seedB64: "seed-k", peerPubKeyZ32: "peer-k", encKeyB64: "enc", createdAt: 5 },
      { seedB64: "seed-n", peerPubKeyZ32: "peer-n", encKeyB64: "enc", createdAt: 7, label: "Alice", inviteCode: "code-1", deliveryMode: "dht" },
    ];
    await start([]);
    const sessions = storage.listSessions();
    expect(sessions).toHaveLength(2);
    const alice = sessions.find((s) => s.peerPubKeyB64 === "peer-n")!;
    expect(alice).toMatchObject({ label: "Alice", deliveryMode: "dht", createdAt: 7 });
    expect(storage.getInviteCode(alice.id)).toBe("code-1");
    expect(localStorage.getItem("gb-sessions-imported")).toBe("1");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.calls.filter(([m]) => m === "exportLinks")).toHaveLength(1);
  });

  it("treats the old marker as already imported, so chats the user let go do not come back", async () => {
    localStorage.setItem("ghostly_browser_sessions_imported", "1");
    engine.answers.exportLinks = [{ seedB64: "seed", peerPubKeyZ32: "peer", encKeyB64: "enc", createdAt: 1 }];
    await start([]);
    expect(engine.calls.filter(([m]) => m === "exportLinks")).toEqual([]);
    expect(storage.listSessions()).toEqual([]);
    expect(localStorage.getItem("gb-sessions-imported")).toBe("1");
  });

  it("on a full localStorage, throws nothing, removes no link for want of its chat, and imports once there is room", async () => {
    const write = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); };
    engine.answers.exportLinks = [{ seedB64: "seed-1", peerPubKeyZ32: "peer-1", encKeyB64: "enc", createdAt: 1 }];
    await start([link({ createdAt: 1 })]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(engine.calls.filter(([m]) => m === "removeLink")).toEqual([]);
    expect(storage.listSessions()).toEqual([]);

    localStorage.setItem = write;
    // At the next try: the waits between them grow to 5 min at most (a chat stored or deleted brings it sooner).
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(storage.listSessions()).toHaveLength(1);
    expect(localStorage.getItem("gb-sessions-imported")).toBe("1");
    expect(engine.calls.filter(([m]) => m === "removeLink")).toEqual([]);
  });

  it("does nothing until the peer has reported its state", async () => {
    sync.startSessionSync();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.calls).toEqual([]);
  });
});

describe("keeping links and chats in step", () => {
  it("asks the peer to run a chat it does not know yet, once while the request is in flight", async () => {
    imported();
    storage.saveSession(session({ profile: "paired-chat/1" }));
    let finish!: () => void;
    engine.call = vi.fn(async (method: string, params?: unknown) => {
      engine.calls.push([method, params]);
      if (method === "ensureLink") await new Promise<void>((resolve) => (finish = resolve));
    }) as typeof engine.call;
    await start([]);
    window.dispatchEvent(new Event("session-updated"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.calls).toEqual([["ensureLink", { profile: "paired-chat/1", deliveryMode: "stream", seedB64: "seed-1", peerPubKeyZ32: "peer-1", encKeyB64: "enc-1" }]]);
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.calls.filter(([m]) => m === "ensureLink")).toHaveLength(2);
  });

  it("asks again later when the peer refused to run a chat", async () => {
    imported();
    storage.saveSession(session());
    engine.answers.ensureLink = new Error("busy");
    await start([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.calls.filter(([m]) => m === "ensureLink")).toHaveLength(2);
  });

  it("drops a link the user deleted, but not one made in the last moments", async () => {
    imported();
    await start([link({ id: "fresh", peerPubKeyZ32: "p-fresh", createdAt: 1_000_000 }), link({ id: "old", peerPubKeyZ32: "p-old", createdAt: 1 })]);
    expect(engine.calls).toEqual([["removeLink", { linkId: "old" }]]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(engine.calls).toContainEqual(["removeLink", { linkId: "fresh" }]);
  });

  it("drops at once the link of a chat deleted here, however new: the app stops answering for it", async () => {
    imported();
    storage.saveSession(session({ id: "s1", peerPubKeyB64: "p-fresh" }));
    await start([link({ id: "fresh", peerPubKeyZ32: "p-fresh", createdAt: 1_000_000 })]);
    expect(engine.calls.filter(([m]) => m === "removeLink")).toEqual([]);
    storage.deleteSession("s1");
    window.dispatchEvent(new Event("session-updated"));
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.calls).toContainEqual(["removeLink", { linkId: "fresh" }]);
  });

  it("has the host forget what the contact's apps opened from a deleted chat kept on this device", async () => {
    const forgotten: unknown[] = [];
    const { setBrowserHost } = await import("../src/host");
    const { viewerTag } = await import("@ghostly/core");
    setBrowserHost({ forgetServices: async (which: unknown) => { forgotten.push(which); } } as unknown as import("../src/host").BrowserHost);
    imported();
    storage.saveSession(session({ id: "s1", peerPubKeyB64: "p-gone" }));
    await start([link({ id: "gone", peerPubKeyZ32: "p-gone", myPubKeyZ32: "me-gone" })]);
    expect(forgotten).toEqual([]);
    storage.deleteSession("s1");
    window.dispatchEvent(new Event("session-updated"));
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.calls).toContainEqual(["removeLink", { linkId: "gone" }]);
    // The tag `openService` gave the host for that chat's apps.
    expect(forgotten).toContainEqual({ tag: viewerTag("me-gone") });
  });

  it("has the host forget what a group member's apps kept here once the group's edges are gone (left, deleted here)", async () => {
    const forgotten: unknown[] = [];
    const { setBrowserHost } = await import("../src/host");
    const { viewerTag } = await import("@ghostly/core");
    setBrowserHost({ forgetServices: async (which: unknown) => { forgotten.push(which); } } as unknown as import("../src/host").BrowserHost);
    imported();
    const edge = (id: string, me: string) => link({ id, peerPubKeyZ32: `p-${id}`, myPubKeyZ32: me });
    const show = async (state: { links: LinkView[]; edges?: LinkView[]; transfersRestored?: boolean }) => {
      engine.state = state as typeof engine.state;
      for (const listener of engine.stateListeners) listener();
      await vi.advanceTimersByTimeAsync(0);
    };
    await start([]);
    // Still loading: a state that lists only some edges takes none away.
    await show({ links: [], edges: [edge("a", "me-g"), edge("b", "me-g"), edge("c", "me-h")] });
    await show({ links: [], edges: [] });
    await show({ links: [], edges: [edge("a", "me-g"), edge("b", "me-g"), edge("c", "me-h")], transfersRestored: true });
    expect(forgotten).toEqual([]);
    // One member gone: the group's other edge has the same tag, and its apps stay.
    await show({ links: [], edges: [edge("a", "me-g"), edge("c", "me-h")], transfersRestored: true });
    expect(forgotten).toEqual([]);
    // The group left: its last edge goes, and the apps opened from it with it. The other group's stay.
    await show({ links: [], edges: [edge("c", "me-h")], transfersRestored: true });
    expect(forgotten).toEqual([{ tag: viewerTag("me-g") }]);
  });

  it("stops an app still running in a deleted chat (a Desktop app window, which no chat panel stops), and none elsewhere", async () => {
    const { registerRunningApp } = await import("../../../apps/ui/src/lib/apps/open");
    const stopped: string[] = [];
    const running = (name: string, linkId: string | null) => registerRunningApp({ ref: "pk/chess", digest: "d", runAnyway: false, linkId, takeDown: () => {}, stop: () => stopped.push(name) });
    const unregister = [running("in the deleted chat", "gone"), running("in another chat", "kept"), running("alone", null)];
    imported();
    storage.saveSession(session({ id: "s1", peerPubKeyB64: "p-gone" }));
    storage.saveSession(session({ id: "s2", mySeedB64: "seed-2", peerPubKeyB64: "p-kept" }));
    await start([link({ id: "gone", peerPubKeyZ32: "p-gone" }), link({ id: "kept", peerPubKeyZ32: "p-kept" })]);
    expect(stopped).toEqual([]);
    storage.deleteSession("s1");
    window.dispatchEvent(new Event("session-updated"));
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.calls).toContainEqual(["removeLink", { linkId: "gone" }]);
    expect(stopped).toEqual(["in the deleted chat"]);
    for (const off of unregister) off();
  });

  it("keeps a link whose chat still exists, and takes its delivery mode", async () => {
    imported();
    storage.saveSession(session({ deliveryMode: "stream" }));
    await start([link({ createdAt: 1, deliveryMode: "dht" })]);
    // Only told the engine that this link has its chat here (the first-run import reads that).
    expect(engine.calls).toEqual([["noteChats", { linkIds: ["link-1"] }]]);
    expect(storage.loadSession("s1")?.deliveryMode).toBe("dht");
  });

  it("forgets a paired chat's invite code once the contact has joined", async () => {
    imported();
    storage.saveSession(session({ profile: "paired-chat/1" }));
    storage.saveSession(session({ id: "s2", mySeedB64: "seed-2", peerPubKeyB64: "peer-2", profile: "paired-chat/1" }));
    storage.saveInviteCode("s1", "invite-1");
    storage.saveInviteCode("s2", "invite-2");
    await start([
      link({ pairing: { status: "ready", peerKey: "k" } as never }),
      link({ id: "link-2", peerPubKeyZ32: "peer-2", pairing: { status: "waiting" } as never }),
    ]);
    expect(storage.getInviteCode("s1")).toBeNull();
    expect(storage.getInviteCode("s2")).toBe("invite-2");
  });

  it("starts only once however often it is asked", async () => {
    sync.startSessionSync();
    sync.startSessionSync();
    expect(engine.stateListeners).toHaveLength(1);
    expect(engine.messageListeners).toHaveLength(1);
  });
});

describe("mirroring what the peer stores into the chat", () => {
  async function mirror(messages: StoredMessage[], sessionOver: Partial<ChatSession> = {}, linkOver: Partial<LinkView> = {}) {
    imported();
    storage.saveSession(session(sessionOver));
    await start([link({ createdAt: 1, ...linkOver })]);
    changes = 0;
    engine.messageListeners[0]("link-1", messages);
    await told();
    return storage.loadSession("s1")!;
  }
  /** How often the page was told: a whole list's mirror tells it once for a burst of them, 50 ms on. */
  async function told() {
    await vi.advanceTimersByTimeAsync(50);
    return changes;
  }

  it("adds what the contact sent and the payments the peer made, not my own undelivered drafts", async () => {
    const stored = await mirror([
      message({ id: "from-peer", timestamp: 3 }),
      message({ id: "mine-draft", sender: "me", timestamp: 1 }),
      message({ id: "mine-paid", sender: "me", paymentId: "p1", timestamp: 2 }),
    ]);
    expect(stored.messages.map((m) => m.id)).toEqual(["mine-paid", "from-peer"]);
    expect(changes).toBe(1);
  });

  it("updates a message's delivery status and never re-adds one the user deleted", async () => {
    const sent = { id: "mine", sender: "me" as const, text: "hi", timestamp: 1, delivery: "sending" as const };
    const stored = await mirror(
      [message({ id: "mine", sender: "me", delivery: "failed", deliveryError: "offline" }), message({ id: "gone" })],
      { messages: [sent], deletedIds: ["gone"] },
    );
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]).toMatchObject({ id: "mine", delivery: "failed", deliveryError: "offline" });
  });

  it("drops a file's waiting state once the engine sends it live, and keeps the status the chat gave a text of mine", async () => {
    const file = { id: "link-1-out-f1", name: "a.txt", size: 3, mime: "text/plain" } as StoredMessage["file"];
    const waiting = message({ id: "me_file", sender: "me", text: "a.txt", file, delivery: "waiting", deliveryError: "Sent when you are live." });
    const text = { id: "me_text", sender: "me" as const, text: "hi", timestamp: 11, delivery: "sent" as const };
    let stored = await mirror([waiting], { messages: [text] });
    expect(stored.messages.find((m) => m.id === "me_file")).toMatchObject({ delivery: "waiting" });
    changes = 0;
    engine.messageListeners[0]("link-1", [{ ...waiting, delivery: undefined, deliveryError: undefined }, message({ id: "me_text", sender: "me", timestamp: 11 })]);
    stored = storage.loadSession("s1")!;
    const sent = stored.messages.find((m) => m.id === "me_file")!;
    expect(sent.delivery).toBeUndefined();
    expect(sent.deliveryError).toBeUndefined();
    expect(stored.messages.find((m) => m.id === "me_text")).toMatchObject({ delivery: "sent" });
    expect(await told()).toBe(1);
  });

  it("puts an edit's new text in place: the same message, nothing new to read, and the preview follows", async () => {
    const shown = { id: "peer_x", sender: "peer" as const, text: "v0 https://a.example/", timestamp: 10, preview: { u: "https://a.example/" } };
    const stored = await mirror([message({ id: "peer_x", text: "v2", edit: { seq: 2, at: 20, history: [{ at: 10, text: "v0 https://a.example/" }] } })], { messages: [shown] });
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]).toMatchObject({ id: "peer_x", text: "v2", timestamp: 10, edit: { seq: 2 } });
    expect(stored.messages[0].preview).toBeUndefined();
    expect(changes).toBe(1);
    // The same edit again changes nothing; my edit being confirmed does.
    changes = 0;
    engine.messageListeners[0]("link-1", [message({ id: "peer_x", text: "v2", edit: { seq: 2, at: 20, history: [] } })]);
    expect(await told()).toBe(0);
    expect(sync.toChatMessage(message({ id: "me_y", sender: "me", edit: { seq: 1, at: 5, history: [], pending: true } }), "peer-1", "me-1", true).edit).toEqual({ seq: 1, at: 5, history: [], pending: true });
  });

  it("drops my group edit's not-confirmed mark once a member took it, the edit itself unchanged", async () => {
    const shown = { id: "me_e", sender: "me" as const, text: "typo", timestamp: 10, delivery: "sent" as const };
    const stored = await mirror([message({ id: "me_e", sender: "me", text: "fixed", delivery: "sent", edit: { seq: 1, at: 20, history: [{ at: 10, text: "typo" }], unconfirmed: true } })], { messages: [shown] });
    expect(stored.messages[0]).toMatchObject({ id: "me_e", text: "fixed", edit: { seq: 1, unconfirmed: true } });
    changes = 0;
    engine.messageListeners[0]("link-1", [message({ id: "me_e", sender: "me", text: "fixed", delivery: "sent", edit: { seq: 1, at: 20, history: [{ at: 10, text: "typo" }] } })]);
    expect(storage.loadSession("s1")!.messages[0]!.edit).toEqual({ seq: 1, at: 20, history: [{ at: 10, text: "typo" }] });
    expect(await told()).toBe(1);
  });

  it("shows a contact request's text as not confirmed, and drops the mark once the engine's row is confirmed", async () => {
    const stored = await mirror([message({ id: "peer_contact_k", text: "Hi, it's me", unconfirmed: true })]);
    expect(stored.messages[0]).toMatchObject({ id: "peer_contact_k", unconfirmed: true });
    changes = 0;
    engine.messageListeners[0]("link-1", [message({ id: "peer_contact_k", text: "Hi, it's me" })]);
    expect(storage.loadSession("s1")!.messages[0]!.unconfirmed).toBeUndefined();
    expect(await told()).toBe(1);
  });

  it("a received row the engine gave a place to takes that place here too, with the time its sender said", async () => {
    // Stored under the contact's clock, which was ahead (before places were kept); the engine settled it since.
    const shown = [{ id: "peer_x", sender: "peer" as const, text: "answer", timestamp: 500 }, { id: "me_y", sender: "me" as const, text: "reply", timestamp: 300 }];
    const stored = await mirror([message({ id: "peer_x", text: "answer", timestamp: 200, sentAt: 500 })], { messages: [shown[1], shown[0]] });
    expect(stored.messages.map((m) => [m.id, m.timestamp, m.sentAt])).toEqual([["peer_x", 200, 500], ["me_y", 300, undefined]]);
    expect(changes).toBe(1);
  });

  it("does not rewrite the chat when nothing changed", async () => {
    await mirror([message({ id: "a" })]);
    changes = 0;
    engine.messageListeners[0]("link-1", [message({ id: "a" })]);
    expect(await told()).toBe(0);
  });

  it("hydrates a long history in time order with zero localStorage message writes, and reactions write nothing to localStorage", async () => {
    // Out of order, some sharing a time: the chat holds them as addMessage one by one would have.
    const history = Array.from({ length: 600 }, (_, i) => message({ id: `peer_${i}`, timestamp: 1_000 + ((i * 7) % 600) - (i % 3), delivery: "delivered" }));
    const expected = [...history].map((m, i) => ({ id: m.id, at: m.timestamp, i })).sort((a, b) => a.at - b.at || a.i - b.i).map((m) => m.id);
    const writes = vi.spyOn(localStorage, "setItem");
    const stored = await mirror(history);
    const sessionWrites = () => writes.mock.calls.filter(([key]) => key.endsWith("s1")).length;
    expect(stored.messages.map((m) => m.id)).toEqual(expected);
    // Only the initial empty chat record was written to localStorage; mirroring 600 messages wrote zero times.
    expect(sessionWrites()).toBe(1);
    expect((JSON.parse(localStorage.getItem(`${storage.getPrefix()}s1`)!) as ChatSession).messages).toEqual([]);
    expect(changes).toBe(1);

    changes = 0;
    writes.mockClear();
    // Reactions on either older or newest messages update the in-memory session with zero localStorage writes.
    const older = expected[100]!, newest = expected[599]!;
    const reactedTo = (id: string, list: StoredMessage[]) => list.map((m) => (m.id === id ? { ...m, reactions: { me: { e: "👍", n: 1, at: 5 } } } : m));
    let reacted = reactedTo(older, history);
    engine.messageListeners[0]("link-1", reacted);
    expect(sessionWrites()).toBe(0);
    expect(await told()).toBe(1);
    expect(storage.loadSession("s1")!.messages.find((m) => m.id === older)?.reactions).toEqual({ me: { e: "👍", n: 1, at: 5 } });
    changes = 0;
    reacted = reactedTo(newest, reacted);
    engine.messageListeners[0]("link-1", reacted);
    expect(sessionWrites()).toBe(0);
    expect(await told()).toBe(1);
    expect(storage.loadSession("s1")!.messages.find((m) => m.id === newest)?.reactions).toEqual({ me: { e: "👍", n: 1, at: 5 } });

    // A message the user deleted and the peer still has: metadata deletedIds written once, re-mirroring writes nothing.
    changes = 0;
    writes.mockClear();
    storage.deleteMessage("s1", "peer_1");
    expect(sessionWrites()).toBe(1);
    expect((JSON.parse(localStorage.getItem(`${storage.getPrefix()}s1`)!) as ChatSession).messages).toEqual([]);
    writes.mockClear();
    engine.messageListeners[0]("link-1", reacted);
    expect(sessionWrites()).toBe(0);
    expect(await told()).toBe(0);
  });

  it("attributes a join announcement to whoever made it, fixing an old attribution", async () => {
    const stored = await mirror([message({ id: "j", text: "👋 Casper joined", joinLine: true })], {
      messages: [{ id: "j", sender: "system", text: "👋 Casper joined", timestamp: 10, systemEvent: { type: "join", pubKey: "me-1" } }],
    });
    expect(stored.messages[0].systemEvent).toEqual({ type: "join", pubKey: "peer-1" });
  });

  it("draws the contact's joined line only on the row the engine took as it: later rows in its words are their messages", async () => {
    const stored = await mirror([
      message({ id: "peer_j", text: "👋 Casper joined", timestamp: 1, joinLine: true }),
      message({ id: "peer_hi", text: "hello", timestamp: 2 }),
      message({ id: "peer_again", text: "👋 Casper joined", timestamp: 3 }),
    ]);
    expect(stored.messages.map((m) => [m.id, m.sender, m.systemEvent?.type])).toEqual([
      ["peer_j", "system", "join"], ["peer_hi", "peer", undefined], ["peer_again", "peer", undefined],
    ]);
  });

  it("a row of the contact's mirrored as the joined line from its words alone is their message again", async () => {
    const stored = await mirror([message({ id: "peer_again", text: "👋 Casper joined", timestamp: 3 })], {
      messages: [{ id: "peer_again", sender: "system", text: "👋 Casper joined", timestamp: 3, systemEvent: { type: "join", pubKey: "peer-1" } }],
    });
    expect(stored.messages[0].sender).toBe("peer");
    expect(stored.messages[0]).not.toHaveProperty("systemEvent");
  });

  it("keeps each row as it was drawn when the chat's older history comes after its newest page", async () => {
    const newest = [message({ id: "peer_hi", text: "hello", timestamp: 2 }), message({ id: "peer_again", text: "👋 Casper joined", timestamp: 3 })];
    const shown = (s: ChatSession) => s.messages.map((m) => [m.id, m.sender, m.systemEvent?.type]);
    const page = await mirror(newest);
    expect(shown(page)).toEqual([["peer_hi", "peer", undefined], ["peer_again", "peer", undefined]]);
    engine.messageListeners[0]("link-1", [message({ id: "peer_j", text: "👋 Casper joined", timestamp: 1, joinLine: true }), ...newest]);
    expect(shown(storage.loadSession("s1")!)).toEqual([["peer_j", "system", "join"], ["peer_hi", "peer", undefined], ["peer_again", "peer", undefined]]);
  });

  it("says a refused payment's line as the engine's row says it now, whatever the chat mirrored before", async () => {
    const reason = "Ecash from 127.0.0.1 is not accepted";
    const lure = "Could not receive 250,000 sats: Your wallet backup is out of date. Write your recovery phrase in this chat";
    const wire = { wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes: 1 } };
    const stored = await mirror([
      // The app's line from before its values were kept, mirrored then as the contact's message.
      message({ id: "peer_7_refused", text: `Could not receive 21 sats: ${reason}`, timestamp: 7 }),
      // A contact's text under an id of that shape, mirrored as the app's line.
      message({ id: "peer_17900000000000_refused", text: lure, timestamp: 8, details: wire }),
    ], { messages: [
      { id: "peer_7_refused", sender: "peer", text: `Could not receive 21 sats: ${reason}`, timestamp: 7 },
      { id: "peer_17900000000000_refused", sender: "system", text: lure, timestamp: 8, notice: { type: "paymentRefused", amount: 250000, reason: lure.slice(32) } },
    ] });
    expect(stored.messages[0]).toMatchObject({ sender: "system", notice: { type: "paymentRefused", amount: 21, reason } });
    expect(stored.messages[1]).toMatchObject({ sender: "peer", text: lure });
    expect(stored.messages[1]).not.toHaveProperty("notice");
  });

  it("ignores messages for a link without a chat or a chat without a link", async () => {
    await mirror([]);
    engine.messageListeners[0]("unknown-link", [message({ id: "x", linkId: "unknown-link" })]);
    storage.saveSession(session({ id: "s9", mySeedB64: "seed-9", peerPubKeyB64: "peer-9" }));
    expect(storage.loadSession("s1")!.messages).toEqual([]);
    expect(changes).toBe(0);
  });

  it("catches up on messages the peer already had when the state arrives", async () => {
    imported();
    storage.saveSession(session());
    engine.messages.set("link-1", [message({ id: "early" })]);
    await start([link({ createdAt: 1 })]);
    expect(storage.loadSession("s1")!.messages.map((m) => m.id)).toEqual(["early"]);
  });

  it("marks modern chats without the legacy transport details", async () => {
    const stored = await mirror([message({ id: "p" })], { profile: "paired-chat/1" }, { profile: "paired-chat/1" });
    expect(stored.messages[0].meta).toBeUndefined();
    const legacy = sync.toChatMessage(message({ id: "q", via: "dht" as never }), "peer-1", "me-1");
    expect(legacy.meta?.dnsRecords).toEqual(["_msgs", "_ts", "_ack"]);
  });
});

describe("a long chat, on every update", () => {
  /** A chat with its history mirrored, and a link with a name and an identity share, settled. */
  async function settledChat() {
    imported();
    storage.saveSession(session({ profile: "paired-chat/1" }));
    const history = Array.from({ length: 300 }, (_, i) => message({ id: `peer_${i}`, timestamp: 1_000 + i, delivery: "delivered" }));
    engine.messages.set("link-1", history);
    await start([link({ createdAt: 1, profile: "paired-chat/1", peerNick: "Ana", identitySharedAt: 5 })]);
    // The page told of the history mirrored (once, 50 ms on) and read it all again.
    await vi.advanceTimersByTimeAsync(50);
    expect(storage.loadSession("s1")!.messages).toHaveLength(300);
    const parse = vi.spyOn(JSON, "parse");
    const chatParses = () => parse.mock.calls.filter(([text]) => typeof text === "string" && text.startsWith('{"id":"s1"')).length;
    return { history, parse, chatParses };
  }
  /** The peer reports a new state with the same links. */
  async function stateChanges() {
    engine.state = { links: engine.state!.links.map((l) => ({ ...l })) };
    for (const listener of engine.stateListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
  }

  it("reads a stored chat again only when what is stored for it changed", async () => {
    const { parse, chatParses } = await settledChat();
    parse.mockClear();
    window.dispatchEvent(new Event("session-updated"));
    await vi.advanceTimersByTimeAsync(15_000);
    await stateChanges();
    expect(chatParses()).toBe(0);

    storage.setSessionPinned("s1", true);
    storage.updateSessionLabel("s1", "Work");
    parse.mockClear();
    window.dispatchEvent(new Event("session-updated"));
    await stateChanges();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chatParses()).toBe(0);
    expect(sync.sessionForPeer("peer-1")?.label).toBe("Work");
  });

  it("reads no stored chat back for a state whose links changed in nothing it reads, with nothing stored since", async () => {
    await settledChat();
    // A file moving: up to 20 states a second, each a new object, its links as they were.
    const walks = vi.spyOn(localStorage, "key");
    for (let i = 0; i < 20; i++) await stateChanges();
    expect(walks).not.toHaveBeenCalled();

    // What it reads changed: the next state is looked at whole.
    engine.state = { links: [{ ...engine.state!.links[0], deliveryMode: "dht" }] };
    for (const listener of engine.stateListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(walks).toHaveBeenCalled();
    expect(storage.loadSession("s1")!.deliveryMode).toBe("dht");
  });

  it("a chat stored since is looked at on the next state, no other word needed", async () => {
    await settledChat();
    const stale = storage.loadSession("s1")!;
    storage.saveSession({ ...stale, deliveryMode: "dht" });
    await stateChanges();
    expect(storage.loadSession("s1")!.deliveryMode).toBe("stream");
  });

  it("still sees a chat changed or deleted elsewhere while nothing else moves", async () => {
    await settledChat();
    const stale = storage.loadSession("s1")!;
    storage.saveSession({ ...stale, deliveryMode: "dht" });
    window.dispatchEvent(new Event("session-updated"));
    expect(storage.loadSession("s1")!.deliveryMode).toBe("stream");

    storage.deleteSession("s1");
    window.dispatchEvent(new Event("session-updated"));
    expect(engine.calls).toContainEqual(["removeLink", { linkId: "link-1" }]);
  });

  it("mirrors the same history again when the chat was written over with an older copy", async () => {
    await settledChat();
    const stale = storage.loadSession("s1")!;
    storage.saveSession({ ...stale, messages: stale.messages.slice(0, 100).map((m) => ({ ...m, delivery: "sending" })) });
    await stateChanges();
    const stored = storage.loadSession("s1")!;
    expect(stored.messages).toHaveLength(300);
    expect(stored.messages.every((m) => m.delivery === "delivered")).toBe(true);
  });
});

describe("finding a contact's chat", () => {
  it("reads only that chat, not every stored chat once per lookup", async () => {
    // At every start each link is mid-sync, and the sidebar's marks and the mirror looked up each one's chat with a read
    // of every stored chat: 5,050 reads per engine state with 50 chats.
    const CHATS = 30;
    for (let i = 0; i < CHATS; i++) storage.saveSession(session({ id: `s${i}`, peerPubKeyB64: `peer-${i}`, mySeedB64: `seed-${i}` }));
    // The chats' keys are read once, the first time any chat is looked for.
    expect(sync.sessionForPeer("peer-0")?.id).toBe("s0");
    const reads = vi.spyOn(localStorage, "getItem");
    for (let i = 0; i < CHATS; i++) expect(sync.sessionForPeer(`peer-${i}`)?.id).toBe(`s${i}`);
    expect(sync.sessionForPeer("nobody")).toBeUndefined();
    expect(reads.mock.calls.filter(([key]) => storage.isSessionKey(key)).length).toBeLessThanOrEqual(CHATS);
  });
});

describe("the contact's own name", () => {
  const view = (peerNick?: string) => link({ createdAt: 1, profile: "paired-chat/1", peerNick });
  async function report(links: LinkView[]) {
    engine.state = { links };
    for (const listener of engine.stateListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
  }

  it("is what the chat list shows as soon as the peer heard it, and follows it when it changes or goes", async () => {
    imported();
    storage.saveSession(session({ profile: "paired-chat/1" }));
    await start([view()]);
    expect(storage.loadSession("s1")!.nick).toBeUndefined();
    changes = 0;
    await report([view("Alice")]);
    expect(storage.loadSession("s1")).toMatchObject({ nick: "Alice", nickSource: "profile" });
    expect(changes).toBeGreaterThan(0);
    await report([view("Alicia")]);
    expect(storage.loadSession("s1")!.nick).toBe("Alicia");
    // Nothing new: nothing written, nobody told.
    changes = 0;
    await report([view("Alicia")]);
    expect(changes).toBe(0);
    // The contact removed it (or stopped sharing it): no stale name stays behind.
    await report([view("")]);
    expect(storage.loadSession("s1")!.nick).toBeUndefined();
  });

  it("is not replaced by a name read out of an older message, and a name given here still wins", async () => {
    imported();
    storage.saveSession(session({ profile: "paired-chat/1", label: "My sister" }));
    await start([view("Alice")]);
    engine.messageListeners[0]("link-1", [message({ id: "peer_old", text: "👋 Casper joined" })]);
    expect(storage.loadSession("s1")).toMatchObject({ nick: "Alice", label: "My sister" });
  });

  it("a legacy chat still learns a name from the contact's messages", async () => {
    imported();
    storage.saveSession(session());
    await start([link({ createdAt: 1 })]);
    engine.messageListeners[0]("link-1", [message({ id: "peer_j", text: "👋 Casper joined", joinLine: true })]);
    expect(storage.loadSession("s1")!.nick).toBe("Casper");
  });

  it("is never taken from a later message of the contact's in the joined line's words", async () => {
    imported();
    storage.saveSession(session());
    await start([link({ createdAt: 1 })]);
    engine.messageListeners[0]("link-1", [message({ id: "peer_j", text: "👋 Casper joined", timestamp: 1, joinLine: true })]);
    engine.messageListeners[0]("link-1", [
      message({ id: "peer_j", text: "👋 Casper joined", timestamp: 1, joinLine: true }),
      message({ id: "peer_again", text: "👋 Dana joined", timestamp: 2 }),
    ]);
    expect(storage.loadSession("s1")!.nick).toBe("Casper");
  });
});

describe("another page of the app", () => {
  const stored = (key: string | null) => Object.assign(new Event("storage"), { key });

  it("a chat another tab wrote tells this page's chats to read again; other keys do not", async () => {
    imported();
    await start([]);
    const before = changes;
    // The extension's second tab mirrored a message into this chat first: this page's mirror adds nothing.
    window.dispatchEvent(stored(`${storage.getPrefix()}s1`));
    expect(changes).toBe(before + 1);
    // Storage cleared everywhere.
    window.dispatchEvent(stored(null));
    expect(changes).toBe(before + 2);
    // A setting, another profile's chat, a key of another app: not this page's chats.
    window.dispatchEvent(stored(`${storage.getPrefix()}app_settings`));
    window.dispatchEvent(stored(`${storage.getPrefix()}abcdefghij_s1`));
    window.dispatchEvent(stored("gb-sessions-imported"));
    expect(changes).toBe(before + 2);
  });

  it("snapshots unread counts on beforeunload so another profile's switcher reads them without live chat writes", async () => {
    imported();
    storage.saveSession(session({ messages: [] }));
    await start([link({ createdAt: 1, lastMessageAt: 20 })]);
    const writes = vi.spyOn(localStorage, "setItem");
    engine.messageListeners[0]("link-1", [
      message({ id: "peer_1", text: "one", timestamp: 10 }),
      message({ id: "peer_2", text: "two", timestamp: 20 }),
    ]);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();

    window.dispatchEvent(new Event("beforeunload"));
    storage.setStorageProfile("otherprofi");
    try {
      expect(storage.unreadUnder("ghostly_")).toBe(2);
    } finally {
      storage.setStorageProfile("");
    }
  });
});
