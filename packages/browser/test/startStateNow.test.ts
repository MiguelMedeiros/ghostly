import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import type { EngineState, StoredLink } from "../src/shared/types";
// covers: chats.list.rows

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
let node: GhostlyNode | undefined;
afterEach(async () => { await node?.shutdown(); node = undefined; vi.restoreAllMocks(); });

function chat(i: number): StoredLink {
  return { id: `chat-${i}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64,
    pairedPeerKey: createIdentity().pubKeyZ32 };
}

/**
 * The chat list draws once the pages have the groups and every chat (apps/ui/src/lib/sessionHydration.ts). The state
 * that said so went out on `emitState`'s 50 ms wait, and in the web app that wait runs on the page's own thread: the
 * state with every chat reached the page only once the escrow, the public profiles and the links had started, 110 ms
 * after the last chat was read at 40 chats on a phone's pace, and the list stayed empty meanwhile. Both go out at once.
 */
it("a start tells the pages of the groups before it reads the chats, and of every chat before anything else starts", async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  for (let i = 0; i < 3; i++) {
    await db.putLink(chat(i));
    await db.putMessage({ linkId: `chat-${i}`, id: `m-${i}`, text: "hi", sender: "peer", timestamp: 1000 + i, via: "datalink" });
  }
  const states: EngineState[] = [];
  node = new GhostlyNode({ onState: s => states.push(s), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport: fixture as never, automaticWallets: false, nativeTransports: {} });
  // What the pages had heard as the first chat's history was read, and as the escrow started (right after the chats).
  let atFirstChat: EngineState[] | undefined;
  const readPage = db.getMessagePage.bind(db);
  vi.spyOn(db, "getMessagePage").mockImplementation(async (linkId, opts) => {
    if (linkId.startsWith("chat-")) atFirstChat ??= [...states];
    return readPage(linkId, opts);
  });
  let atEscrow: EngineState[] | undefined;
  const escrowStart = node.escrowOps.start.bind(node.escrowOps);
  vi.spyOn(node.escrowOps, "start").mockImplementation(() => { atEscrow = [...states]; return escrowStart(); });
  await node.start();
  expect(atFirstChat?.some(s => s.groupsLoaded)).toBe(true);
  const last = atEscrow?.at(-1);
  expect(last?.transfersRestored).toBe(true);
  expect(last?.links.map(l => l.id).sort()).toEqual(["chat-0", "chat-1", "chat-2"]);
}, 30000);
