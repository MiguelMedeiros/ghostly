import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { fileStore } from "../src/shared/idb";
import type { StoredLink } from "../src/shared/types";
// covers: chat.paired.send, files.persistence

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
let node: GhostlyNode | undefined;
afterEach(async () => { await node?.shutdown(); node = undefined; vi.restoreAllMocks(); });

function chat(i: number): StoredLink {
  return { id: `chat-${i}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64,
    pairedPeerKey: createIdentity().pubKeyZ32 };
}

/**
 * A one-shot about one chat (`deferChats`) leaves the other saved chats unstarted, but its start still read every chat's
 * whole history: +0.45 s and +80 MB per 50,000 messages in the profile, for a command that reads 5 rows of one chat.
 * Each chat now reads its newest row at start, and its history once the command names it.
 */
it("a run that leaves the saved chats unstarted reads their newest rows at start, and a chat's history once it is named", async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  for (let i = 0; i < 3; i++) {
    await db.putLink(chat(i));
    for (let m = 0; m < 3; m++) await db.putMessage({ linkId: `chat-${i}`, id: `m-${i}-${m}`, text: "hi", sender: "peer", timestamp: 1000 * (i + 1) + m, via: "datalink" });
  }
  // A file whose transfer the last run left half done: only the chat's restore says it was interrupted.
  const file = "chat-1-out-w1";
  await fileStore.put({ id: file, linkId: "chat-1", blob: new Blob(["hello"]), createdAt: 1, direction: "out", wireId: "w1",
    transfer: { state: "transferring", transferred: 2, size: 5 } });
  const read: string[] = [];
  const whole = vi.spyOn(db, "getMessages");
  const paged = db.getMessagePage.bind(db);
  vi.spyOn(db, "getMessagePage").mockImplementation(async (linkId, opts) => {
    if (linkId.startsWith("chat-") && opts.limit > 1) read.push(linkId);
    return paged(linkId, opts);
  });
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixture as never, automaticWallets: false, nativeTransports: {}, deferChats: true });
  await node.start();
  expect(read).toEqual([]);
  expect(whole).not.toHaveBeenCalled();
  // The chat list's order is there all the same: each chat's newest message.
  expect(Object.fromEntries(node.getState().links.map(l => [l.id, l.lastMessageAt]))).toEqual({ "chat-0": 1002, "chat-1": 2002, "chat-2": 3002 });
  expect(node.getState().transfers[file]).toBeUndefined();

  await Promise.all([node.startDeferredChat("chat-1"), node.startDeferredChat("chat-1")]);
  expect(read).toEqual(["chat-1"]);
  expect(whole).not.toHaveBeenCalled();
  expect(node.getState().transfers[file]).toMatchObject({ state: "failed", error: "Transfer interrupted. Retry when connected." });
  expect(node.getState().links.find(l => l.id === "chat-1")?.lastMessageAt).toBe(2002);
  // Started once, it is read no more.
  await node.startDeferredChat("chat-1");
  expect(read).toEqual(["chat-1"]);
}, 30000);

it("a run that left the saved chats unstarted starts them all at once when asked, each history window read once", async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  for (let i = 0; i < 3; i++) {
    await db.putLink(chat(i));
    await db.putMessage({ linkId: `chat-${i}`, id: `m-${i}`, text: "hi", sender: "peer", timestamp: 1000 + i, via: "datalink" });
  }
  const read: string[] = [];
  const whole = vi.spyOn(db, "getMessages");
  const paged = db.getMessagePage.bind(db);
  vi.spyOn(db, "getMessagePage").mockImplementation(async (linkId, opts) => {
    if (linkId.startsWith("chat-") && opts.limit > 1) read.push(linkId);
    return paged(linkId, opts);
  });
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixture as never, automaticWallets: false, nativeTransports: {}, deferChats: true });
  await node.start();
  // One named first (a one-shot's chat) is not read again.
  await node.startDeferredChat("chat-0");
  await node.startDeferredChats();
  expect([...read].sort()).toEqual(["chat-0", "chat-1", "chat-2"]);
  // None is left unstarted: naming one reads nothing more.
  await node.readDeferredChat("chat-2");
  await node.startDeferredChats();
  expect(read).toHaveLength(3);
  expect(whole).not.toHaveBeenCalled();
}, 30000);

/**
 * Its start read each unstarted chat's newest row twice (settling the history, then for the list's order): 38-58 ms of a
 * one-shot for one chat at 2,000 chats. One read now, and a row an earlier version stored ahead of the clock still
 * gives the time it settled at.
 */
it("a run that leaves the saved chats unstarted reads each one's newest row once at start", async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  // Ids of their own: the store keeps the chats the tests above saved.
  for (let i = 10; i < 14; i++) {
    await db.putLink(chat(i));
    await db.putMessage({ linkId: `chat-${i}`, id: `m-${i}`, text: "hi", sender: "peer", timestamp: 1000 + i, via: "datalink" });
  }
  const ahead = Date.now() + 3_600_000;
  await db.putMessage({ linkId: "chat-12", id: "m-ahead", text: "later", sender: "peer", timestamp: ahead, via: "datalink" });
  await db.putMessage({ linkId: "chat-13", id: "m-mine", text: "mine", sender: "me", timestamp: ahead, via: "datalink" });
  const newest = new Map<string, number>();
  const paged = db.getMessagePage.bind(db);
  vi.spyOn(db, "getMessagePage").mockImplementation(async (linkId, opts) => {
    if (linkId.startsWith("chat-") && opts.limit === 1) newest.set(linkId, (newest.get(linkId) ?? 0) + 1);
    return paged(linkId, opts);
  });
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixture as never, automaticWallets: false, nativeTransports: {}, deferChats: true });
  const before = Date.now();
  await node.start();
  expect(Object.fromEntries(newest)).toMatchObject({ "chat-10": 1, "chat-11": 1 });
  const links = Object.fromEntries(node.getState().links.map(l => [l.id, l.lastMessageAt]));
  expect(links).toMatchObject({ "chat-10": 1010, "chat-11": 1011, "chat-13": ahead });
  const settled = (await paged("chat-12", { limit: 1 })).messages[0];
  expect(settled).toMatchObject({ id: "m-ahead", sentAt: ahead });
  expect(settled.timestamp).toBeGreaterThanOrEqual(before);
  expect(settled.timestamp).toBeLessThan(ahead);
  expect(links["chat-12"]).toBe(settled.timestamp);
}, 30000);

it("a run that starts the saved chats hydrates each history window at start without whole-history scans", async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  for (let i = 0; i < 2; i++) {
    await db.putLink(chat(i));
    await db.putMessage({ linkId: `chat-${i}`, id: `m-${i}`, text: "hi", sender: "peer", timestamp: 1000 + i, via: "datalink" });
  }
  const read: string[] = [];
  const whole = vi.spyOn(db, "getMessages");
  const paged = db.getMessagePage.bind(db);
  vi.spyOn(db, "getMessagePage").mockImplementation(async (linkId, opts) => {
    if (linkId.startsWith("chat-") && opts.limit > 1) read.push(linkId);
    return paged(linkId, opts);
  });
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixture as never, automaticWallets: false, nativeTransports: {} });
  await node.start();
  expect(new Set(read)).toEqual(new Set((await db.getLinks()).map(l => l.id)));
  expect(whole).not.toHaveBeenCalled();
}, 30000);
