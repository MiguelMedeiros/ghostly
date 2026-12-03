import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIdentity, createLink, identityFromSeedB64 } from "@ghostly/core";
import { CHAT_BOOT_WINDOW } from "../src/engine/nodeTypes";
import { EngineServer } from "../src/engine/server";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
// covers: chat.reactions

/**
 * The chat list's reaction line across a start. A start reads a long chat's newest messages only: a reaction to an
 * older message, the line before the stop, was not in them, so the line showed an older reaction, or the last message.
 */
const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const servers: EngineServer[] = [];

async function start() {
  const server = new EngineServer({ automaticWallets: false, transport: fixture });
  servers.push(server);
  await server.ready;
  return server.node;
}
async function stop() { for (const server of servers.splice(0)) await server.node.shutdown(); }

beforeEach(async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages], (s) => { for (const n of [STORES.links, STORES.messages]) s[n].clear(); });
});
afterEach(async () => {
  await stop();
  vi.restoreAllMocks();
});

it("shows the reaction to an older message it showed before a start, and the one before it once that is taken back", async () => {
  const id = "chat-long", count = CHAT_BOOT_WINDOW + 44;
  await db.putLink({ ...createLink().mine, id, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: identityFromSeedB64(createIdentity().seedB64).pubKeyZ32 });
  const at = Date.now() - 86_400_000;
  for (let i = 0; i < count; i++) {
    // The contact's 👍 on the newest message, an hour after it was sent.
    const newest = i === count - 1 ? { reactions: { peer: { e: "👍", n: 1, at: at + 3_600_000 } } } : {};
    await db.putMessage({ linkId: id, id: `peer_${i}`, wireId: `w${String(i).padStart(15, "0")}`, text: `hello ${i}`, sender: "peer", timestamp: at + i * 1000, via: "datalink", ...newest });
  }
  const line = (node: Awaited<ReturnType<typeof start>>) => node.getState().links.find((link) => link.id === id)?.lastReaction;

  // My ❤️ on the first message, the oldest, now: the chat list's line.
  let node = await start();
  expect(await node.react({ linkId: id, messageId: "peer_0", emoji: "❤️" })).toEqual({ error: null });
  expect(line(node)).toMatchObject({ emoji: "❤️", by: "me", message: "peer_0", snippet: "hello 0" });
  await stop();

  // After a start, the same line, though the newest messages read hold only the 👍; still no whole read.
  const whole = vi.spyOn(db, "getMessages");
  node = await start();
  expect(line(node)).toMatchObject({ emoji: "❤️", by: "me", message: "peer_0", snippet: "hello 0" });
  expect(whole.mock.calls.filter(([chat]) => chat === id)).toHaveLength(0);

  // Taken back: the reaction before it that stands, the contact's 👍; and so after the next start too.
  expect(await node.react({ linkId: id, messageId: "peer_0", emoji: "" })).toEqual({ error: null });
  expect(line(node)).toMatchObject({ emoji: "👍", by: "peer", message: `peer_${count - 1}` });
  await stop();
  node = await start();
  expect(line(node)).toMatchObject({ emoji: "👍", by: "peer", message: `peer_${count - 1}` });
}, 60_000);
