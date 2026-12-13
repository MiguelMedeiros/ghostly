import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIdentity, createLink, identityFromSeedB64 } from "@ghostly/core";
import { CHAT_BOOT_WINDOW, REACTION_NOTES_KEPT } from "../src/engine/nodeTypes";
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
  vi.useRealTimers();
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

it("after a start, taking back two reactions in a row to older messages reads the chat whole once, not at each", async () => {
  const id = "chat-long-twice", count = CHAT_BOOT_WINDOW + 44;
  await db.putLink({ ...createLink().mine, id, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: identityFromSeedB64(createIdentity().seedB64).pubKeyZ32 });
  const at = Date.now() - 86_400_000;
  for (let i = 0; i < count; i++) {
    await db.putMessage({ linkId: id, id: `peer_${i}`, wireId: `w${String(i).padStart(15, "0")}`, text: `hello ${i}`, sender: "peer", timestamp: at + i * 1000, via: "datalink" });
  }
  const line = (node: Awaited<ReturnType<typeof start>>) => node.getState().links.find((link) => link.id === id)?.lastReaction;

  // My reactions to the three oldest messages, past the newest a start reads, a second apart: the last one is the line.
  let node = await start();
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const [i, emoji] of ["❤️", "🎉", "👍"].entries()) {
    vi.setSystemTime(at + 3_600_000 + i * 1000);
    expect(await node.react({ linkId: id, messageId: `peer_${i}`, emoji })).toEqual({ error: null });
  }
  vi.useRealTimers();
  expect(line(node)).toMatchObject({ emoji: "👍", message: "peer_2" });
  await stop();

  // After a start, two taken back in a row: the first reads the chat whole, and that read finds the one before by its row.
  const whole = vi.spyOn(db, "getMessages");
  node = await start();
  expect(await node.react({ linkId: id, messageId: "peer_2", emoji: "" })).toEqual({ error: null });
  expect(line(node)).toMatchObject({ emoji: "🎉", message: "peer_1" });
  expect(await node.react({ linkId: id, messageId: "peer_1", emoji: "" })).toEqual({ error: null });
  expect(line(node)).toMatchObject({ emoji: "❤️", message: "peer_0" });
  expect(whole.mock.calls.filter(([chat]) => chat === id)).toHaveLength(1);
}, 60_000);

/** A long chat whose oldest rows hold my `emojis`, at `at` +1 s, +3 s, +5 s…, the last one the line the chat list showed. */
async function seedReactions(id: string, at: number, emojis: readonly string[]) {
  const when = (i: number) => at + (2 * i + 1) * 1000;
  await db.putLink({ ...createLink().mine, id, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: identityFromSeedB64(createIdentity().seedB64).pubKeyZ32, reactionShown: { message: `peer_${emojis.length - 1}`, by: "me", emoji: emojis.at(-1)!, at: when(emojis.length - 1) } });
  for (let i = 0; i < CHAT_BOOT_WINDOW + 44; i++) {
    const reactions = i < emojis.length ? { me: { e: emojis[i], n: 1, at: when(i) } } : undefined;
    await db.putMessage({ linkId: id, id: `peer_${i}`, wireId: `w${String(i).padStart(15, "0")}`, text: `hello ${i}`, sender: "peer", timestamp: at - 86_400_000 + i * 1000, via: "datalink", ...(reactions && { reactions }) });
  }
}

it("after a start, a reaction synced from my other device older than the line is shown once the newer ones are taken back", async () => {
  const id = "chat-long-synced", at = Date.now() - 3_600_000;
  // 😮 at +1 s, 🎉 at +3 s, 👍 at +5 s: the line 👍.
  await seedReactions(id, at, ["😮", "🎉", "👍"]);
  const node = await start();
  const line = () => node.getState().links.find((link) => link.id === id)?.lastReaction;
  expect(line()).toMatchObject({ emoji: "👍", message: "peer_2" });

  expect(await node.react({ linkId: id, messageId: "peer_2", emoji: "" })).toEqual({ error: null });
  expect(line()).toMatchObject({ emoji: "🎉", message: "peer_1" });

  // My other device's 😎 at +2 s on another old row: older than the line, so not shown yet; next once 🎉 is taken back.
  const row = await db.patchMessage(id, "peer_3", () => ({ reactions: { me: { e: "😎", n: 1, at: at + 2000 } } }));
  await node.chatOps.noteSyncedReaction(id, row!, "me", "😎", at + 2000);
  expect(line()).toMatchObject({ emoji: "🎉", message: "peer_1" });
  expect(await node.react({ linkId: id, messageId: "peer_1", emoji: "" })).toEqual({ error: null });
  expect(line()).toMatchObject({ emoji: "😎", message: "peer_3" });
}, 60_000);

it("after a start, the reactions kept from a take-back's whole read are the latest few, each read again from its row", async () => {
  const id = "chat-long-many", at = Date.now() - 3_600_000;
  const emojis = ["😀", "😁", "😂", "🤣", "😃", "😄", "😅", "😆", "😉", "😊", "😋", "😎"];
  await seedReactions(id, at, emojis);
  const node = await start();
  const line = () => node.getState().links.find((link) => link.id === id)?.lastReaction;
  expect(line()).toMatchObject({ emoji: "😎", message: `peer_${emojis.length - 1}` });

  // The first take-back reads the chat whole; of the eleven before it, only the latest REACTION_NOTES_KEPT are kept.
  expect(await node.react({ linkId: id, messageId: `peer_${emojis.length - 1}`, emoji: "" })).toEqual({ error: null });
  expect(line()).toMatchObject({ emoji: "😋", message: `peer_${emojis.length - 2}` });
  expect(node.reactionNotesBefore.get(id)?.length).toBe(REACTION_NOTES_KEPT);

  // The one before the line is gone from its row since (taken back by another way): the next take-back skips it.
  await db.patchMessage(id, `peer_${emojis.length - 3}`, () => ({ reactions: { me: { e: "", n: 2, at: at + 60_000 } } }));
  expect(await node.react({ linkId: id, messageId: `peer_${emojis.length - 2}`, emoji: "" })).toEqual({ error: null });
  expect(line()).toMatchObject({ emoji: "😉", message: `peer_${emojis.length - 4}` });
}, 60_000);

it("shows a kept reaction only while it stands on its row and is newer than the newest messages' latest", async () => {
  // The record may say less than the rows: its write is not waited for, so a stop right after a take-back can lose it.
  const count = CHAT_BOOT_WINDOW + 44;
  const at = Date.now() - 86_400_000;
  const kept = { message: "peer_0", by: "me", emoji: "❤️", at: at + 7_200_000 };
  const cases = [
    { name: "taken back", row: { me: { e: "", n: 6, at: at + 7_300_000 } }, kept },
    { name: "another emoji since", row: { me: { e: "🎉", n: 6, at: at + 7_300_000 } }, kept },
    { name: "older than the newest messages' latest", row: { me: { e: "❤️", n: 5, at: at + 60_000 } }, kept: { ...kept, at: at + 60_000 } },
  ];
  for (const [k, { name, row, kept: shown }] of cases.entries()) {
    const id = `chat-stale-${k}`;
    await db.putLink({ ...createLink().mine, id, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: identityFromSeedB64(createIdentity().seedB64).pubKeyZ32, reactionShown: shown });
    for (let i = 0; i < count; i++) {
      // The contact's 👍 on the newest message, an hour after it was sent; the first message's row as the case has it.
      const reactions = i === count - 1 ? { peer: { e: "👍", n: 1, at: at + 3_600_000 } } : i === 0 ? row : undefined;
      await db.putMessage({ linkId: id, id: `peer_${i}`, wireId: `w${String(i).padStart(15, "0")}`, text: `hello ${i}`, sender: "peer", timestamp: at + i * 1000, via: "datalink", ...(reactions && { reactions }) });
    }
    const node = await start();
    expect(node.getState().links.find((link) => link.id === id)?.lastReaction, name).toMatchObject({ emoji: "👍", by: "peer", message: `peer_${count - 1}` });
    await stop();
  }
}, 60_000);
