// covers: push.wake.notify, push.wake.mute
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { generateVapidKeys } from "@ghostly/core";
import { groupChat, setChatMute } from "../../lib/chatMute";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { setPushPlatform, useWakeTableSync, type PushPlatform, type WakeTableEntry, type WakeWords } from "../../lib/wakePush";
import { engineState, fakeEngine, linkView } from "../fakeEngine";
import { clearWakeEntries, writeWakeEntries, type WakeEntry } from "../../../../web/src/sw/wakeStore";

/*
 * The push worker's table, written by the real hook into the real web store (fake-indexeddb): a message that came (or
 * a tick, a read cursor: each says `session-updated`) writes it only when something it holds changed.
 */

const keys = { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: "p", auth: "a" };
const words: WakeWords = { title: "Ghostly", body: "New message" };
const token = (name: string) => `token${name.padStart(17, "a")}`;

/** The web app's platform, its table written by the real store; counts each write and the rows it put. */
function webPlatform() {
  let pending: Promise<void> = Promise.resolve();
  let fail = false;
  const stats = { writes: 0, rows: 0 };
  const syncTable = vi.fn((profile: string, entries: readonly WakeTableEntry[], text: WakeWords) => {
    stats.writes++;
    stats.rows += entries.length;
    if (fail) { fail = false; return (pending = Promise.reject(new Error("quota"))); }
    return (pending = writeWakeEntries(profile, entries as WakeEntry[], text));
  });
  const platform = { supported: () => true, subscribe: vi.fn(async () => keys), current: vi.fn(async () => keys), unsubscribe: vi.fn(async () => {}), syncTable } as unknown as PushPlatform;
  setPushPlatform(platform);
  return { stats, syncTable, settled: () => pending.catch(() => {}), failNext: () => { fail = true; } };
}

/** This profile's rows as the push worker finds them, by token. */
async function rows(profile = ""): Promise<Record<string, WakeEntry>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("ghostly-wake", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("tokens"); request.result.createObjectStore("text"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const store = db.transaction("tokens").objectStore("tokens");
    const range = IDBKeyRange.bound(`${profile}|`, `${profile}|\uffff`);
    const [found, ids] = await Promise.all([store.getAll(range), store.getAllKeys(range)].map((request) => new Promise<unknown[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as unknown[]);
      request.onerror = () => reject(request.error);
    })));
    return Object.fromEntries((ids as string[]).map((id, i) => [id.slice(profile.length + 1), found![i] as WakeEntry]));
  } finally {
    db.close();
  }
}

function chat(id: string, peer: string, extra: Record<string, unknown> = {}): void {
  saveSession({ id, mySeedB64: "s", peerPubKeyB64: peer, encKeyB64: "e", createdAt: 1, messages: [], ...extra } as unknown as ChatSession);
}

function group(id: string, tokens: string[]) {
  return { id, name: id, profile: "mesh", createdAt: 1, isAdmin: false, members: [], invited: [], memberLinks: {}, lastMessageAt: 0, canSend: true, wakeTokens: tokens };
}

const wake = { ...keys, vapid: generateVapidKeys() };
function state(links: ReturnType<typeof linkView>[], groups: ReturnType<typeof group>[] = []) {
  return engineState({ settings: { online: true, nick: "Ghost", relays: [], iceServers: [], mints: [], mintsInitialized: true, wake }, links, groups: groups as never });
}

/** `n` chats with a contact and a token each, and `g` private groups of `m` members (a token per member). */
function profileOf(n: number, g: number, m: number) {
  const links = [];
  for (let i = 0; i < n; i++) {
    chat(`chat${i}`, `peer-${i}`, { label: `Contact ${i}` });
    links.push(linkView({ id: `l-${i}`, peerPubKeyZ32: `peer-${i}`, wakeToken: token(String(i)) }));
  }
  const groups = Array.from({ length: g }, (_, gi) => group(`g${gi}`, Array.from({ length: m }, (_, mi) => token(`g${gi}m${mi}`))));
  return { links, groups };
}

const messages = async (count: number) => {
  for (let i = 0; i < count; i++) window.dispatchEvent(new Event("session-updated"));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("the push worker's table is written only when what it holds changes", () => {
  beforeEach(async () => {
    setPushPlatform(null);
    fakeEngine.on("setWakeMuted", () => undefined);
    await clearWakeEntries("");
  });
  afterEach(() => setPushPlatform(null));

  for (const [n, g, m] of [[50, 2, 10], [200, 10, 20], [500, 20, 30]] as const) {
    it(`${n} chats and ${g} groups of ${m}: 100 messages that change nothing in it write nothing`, async () => {
      const web = webPlatform();
      const { links, groups } = profileOf(n, g, m);
      fakeEngine.setState(state(links, groups));
      renderHook(() => useWakeTableSync(words));
      await web.settled();
      expect(web.stats).toEqual({ writes: 1, rows: n + g * m });
      const first = web.stats.rows;

      await messages(100);
      const perMessage = (web.stats.rows - first) / 100;
      // Rows rewritten per message: n + g×m on every one before (70, 400, 1,100), none now.
      expect({ writes: web.stats.writes - 1, perMessage }).toEqual({ writes: 0, perMessage: 0 });
      await web.settled();
      expect(Object.keys(await rows())).toHaveLength(n + g * m);
    });
  }

  it("each real change still writes it, with the right rows; a message after it writes nothing again", async () => {
    const web = webPlatform();
    chat("chata", "peer-a", { label: "Ana" });
    chat("chatb", "peer-b", { label: "Bo" });
    const a = linkView({ id: "l-a", peerPubKeyZ32: "peer-a", wakeToken: token("a") });
    const b = linkView({ id: "l-b", peerPubKeyZ32: "peer-b", wakeToken: token("b") });
    // A contact whose chat is not stored yet on this page (a first pairing saves it a moment later).
    const c = linkView({ id: "l-c", peerPubKeyZ32: "peer-c", wakeToken: token("c") });
    let links = [a, b, c];
    let groups = [group("g1", [token("m1"), token("m2")])];
    fakeEngine.setState(state(links, groups));
    renderHook(() => useWakeTableSync(words));
    await web.settled();
    expect(await rows()).toEqual({
      [token("a")]: { token: token("a"), path: "/chat/chata", name: "Ana" },
      [token("b")]: { token: token("b"), path: "/chat/chatb", name: "Bo" },
      [token("m1")]: { token: token("m1"), path: "/group/g1" },
      [token("m2")]: { token: token("m2"), path: "/group/g1" },
    });
    let writes = 1;
    /** One more write, then a hundred messages that change nothing: no other. */
    const wrote = async () => {
      writes++;
      expect(web.syncTable).toHaveBeenCalledTimes(writes);
      await web.settled();
      // A message as it comes: saved to its chat, then `session-updated`.
      chat("chata", "peer-a", { label: "Ana", messages: [{ id: `m${writes}`, text: "hi", sent: false, timestamp: writes }] });
      await messages(100);
      expect(web.syncTable).toHaveBeenCalledTimes(writes);
      return rows();
    };

    // Muted, then unmuted.
    setChatMute("chatb", "forever");
    expect((await wrote())[token("b")]).toEqual({ token: token("b"), path: "/chat/chatb", name: "Bo", mutedUntil: "forever" });
    setChatMute("chatb", undefined);
    expect((await wrote())[token("b")]).toEqual({ token: token("b"), path: "/chat/chatb", name: "Bo" });

    // A contact renamed.
    chat("chatb", "peer-b", { label: "Bruno" });
    window.dispatchEvent(new Event("session-updated"));
    expect((await wrote())[token("b")]).toEqual({ token: token("b"), path: "/chat/chatb", name: "Bruno" });

    // A new chat: the contact's chat stored on this page.
    chat("chatc", "peer-c", { label: "Cy" });
    window.dispatchEvent(new Event("session-updated"));
    expect((await wrote())[token("c")]).toEqual({ token: token("c"), path: "/chat/chatc", name: "Cy" });

    // A chat removed (its contact deleted).
    links = [a, c];
    await act(async () => { fakeEngine.setState(state(links, groups)); });
    expect(Object.keys(await wrote()).sort()).toEqual([token("a"), token("c"), token("m1"), token("m2")].sort());

    // A group's members changed: one left, one joined.
    groups = [group("g1", [token("m1"), token("m3")])];
    await act(async () => { fakeEngine.setState(state(links, groups)); });
    expect(Object.keys(await wrote()).sort()).toEqual([token("a"), token("c"), token("m1"), token("m3")].sort());

    // A muted group.
    setChatMute(groupChat("g1"), "forever");
    expect((await wrote())[token("m3")]).toEqual({ token: token("m3"), path: "/group/g1", mutedUntil: "forever" });
    setChatMute(groupChat("g1"), undefined);
    await wrote();

    // A new subscription: a new token for every chat, the old ones gone.
    links = [{ ...a, wakeToken: token("a2") }, { ...c, wakeToken: token("c2") }];
    await act(async () => { fakeEngine.setState(state(links, groups)); });
    expect(Object.keys(await wrote()).sort()).toEqual([token("a2"), token("c2"), token("m1"), token("m3")].sort());
  });

  it("a write that failed is tried again at the next look, though nothing changed", async () => {
    const web = webPlatform();
    chat("chata", "peer-a");
    fakeEngine.setState(state([linkView({ id: "l-a", peerPubKeyZ32: "peer-a", wakeToken: token("a") })]));
    web.failNext();
    renderHook(() => useWakeTableSync(words));
    await web.settled();
    expect(await rows()).toEqual({});
    await messages(1);
    await web.settled();
    expect(web.syncTable).toHaveBeenCalledTimes(2);
    expect(await rows()).toEqual({ [token("a")]: { token: token("a"), path: "/chat/chata" } });
    await messages(10);
    expect(web.syncTable).toHaveBeenCalledTimes(2);
  });

  it("a page loaded again writes it once more, as it cannot know what the last one wrote", async () => {
    const web = webPlatform();
    chat("chata", "peer-a");
    fakeEngine.setState(state([linkView({ id: "l-a", peerPubKeyZ32: "peer-a", wakeToken: token("a") })]));
    const first = renderHook(() => useWakeTableSync(words));
    await messages(5);
    expect(web.syncTable).toHaveBeenCalledTimes(1);
    first.unmount();
    renderHook(() => useWakeTableSync(words));
    expect(web.syncTable).toHaveBeenCalledTimes(2);
  });
});
