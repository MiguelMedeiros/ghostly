import "fake-indexeddb/auto";
// covers: headless.one-shot, headless.engine-passthrough, chat.dht.files
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, dhtFileId } from "@ghostly/core";
import { GhostlyNode } from "@ghostly/browser/engine/node";
import { db } from "@ghostly/browser/engine/db";
import { STORES, fileStore, transact } from "@ghostly/browser/shared/idb";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";

/**
 * A file sent while the contact is away waits in the chat, its offer said on the DHT floor. Deleted for everyone by a
 * one-shot (`ghostly message delete <chat> <id> --everyone --wait none`, `ghostly engine removeMessage`), the command
 * answered once the row was gone, while the floor's withdraw of the offer was still on its way: the one-shot closed the
 * profile then, and the offer stayed on the floor, where the contact's app could still read it, until the profile's
 * next start. The command now ends once the offer left.
 */

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const wireId = "awayfile", messageId = "me_5";
let node: GhostlyNode | undefined;

beforeEach(async () => {
  await transact([STORES.links, STORES.messages, STORES.files], (s) => { for (const n of [STORES.links, STORES.messages, STORES.files]) s[n].clear(); });
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true } as never);
});
afterEach(async () => { await node?.shutdown(); node = undefined; vi.restoreAllMocks(); });

/** A one-shot's profile: a chat with Alice whose waiting file's offer is on the floor, its withdraw slow (`leave` ends it). */
async function oneShot() {
  const chat = { id: "chat-alice", label: "Alice", profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64,
    pairedPeerKey: createIdentity().pubKeyZ32, peerTrust: { version: 1 } } as StoredLink;
  await db.putLink(chat);
  const file = { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 5, mime: "text/plain" };
  await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([new TextEncoder().encode("hello")]), createdAt: 1, direction: "out", wireId,
    transfer: { state: "transferring", transferred: 0, size: 5 } } as never);
  await db.addMessage({ linkId: chat.id, id: messageId, text: "📎 a.txt", sender: "me", timestamp: 5, via: "datalink", delivery: "waiting", fileOnFloor: "sent",
    deliveryError: "Sent when you are live.", file } as never);
  node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} }, { automaticWallets: false, transport: fixture });
  await node.start();
  const floor = { left: false, asked: [] as string[] };
  vi.spyOn(node.fileOps, "withdrawFromFloor").mockImplementation(async (_live, floorId) => {
    floor.asked.push(floorId);
    // A read of the away contact's mailbox the floor's queue waits behind.
    await new Promise((resolve) => setTimeout(resolve, 60));
    floor.left = true;
  });
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "one-shot", version: "test" } as unknown as ApiContext;
  return { ctx, chat, floor };
}

describe("a one-shot delete for everyone of a waiting file", () => {
  it("message delete --everyone --wait none ends once the file's offer left the DHT floor", async () => {
    const { ctx, chat, floor } = await oneShot();
    const answer = await callApi(ctx, "chat.delete", { chat: "Alice", message: messageId, everyone: true, wait: "none" });
    expect(floor.asked).toEqual([dhtFileId(wireId)]);
    expect(floor.left).toBe(true);
    expect(answer).toMatchObject({ chat: chat.id, messageId, deleted: messageId, everyone: true, confirmed: false });
    expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
  });

  it("engine removeMessage ends once the file's offer left the DHT floor", async () => {
    const { ctx, chat, floor } = await oneShot();
    expect(await callApi(ctx, "engine.call", { method: "removeMessage", params: { linkId: chat.id, messageId } })).toEqual({ error: null });
    expect(floor.asked).toEqual([dhtFileId(wireId)]);
    expect(floor.left).toBe(true);
    expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
  });
});
