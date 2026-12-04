// covers: groups.protocol.reactions
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommunitySession, createIdentity, createLink } from "@ghostly/core";
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";
import type { StoredMessage } from "../src/shared/types";

/**
 * What the engine's reactions kept of a chat goes with its history (`Reactions.forget`). A community left and joined
 * again by its link in the same run is the same group id with the same member keys: its catch-up hands back each
 * member's reactions, and the newest of them were still counted as taken, so came back stale and were not shown on
 * the messages that came back. A deleted chat's reactions that waited for their message go with it too.
 */

const fixtureTransport = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const MEMBER = "m".repeat(52);

beforeEach(async () => {
  const names = [STORES.settings, STORES.links, STORES.groups, STORES.messages];
  await transact(names, stores => { for (const name of names) stores[name].clear(); });
});

afterEach(() => { vi.restoreAllMocks(); });

async function setup() {
  await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  const chat = "reactions-chat";
  await db.putLink({ ...createLink().mine, id: chat, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: createIdentity().pubKeyZ32, peerTrust: { version: 1 } });
  const community = CommunitySession.create("Reactions Community", 1_000);
  await db.putGroup({ id: community.id, createdAt: 1_000, community });
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false });
  await node.start();
  return { node, chat, groupId: community.id, g: `group:${community.id}` };
}

describe("a chat's reactions kept by the engine", () => {
  it("go with a community left: joined again by its link, the catch-up's reactions are shown again", async () => {
    const t = await setup();
    try {
      const message: StoredMessage = { linkId: t.g, id: `${MEMBER}:1:1`, text: "hello", sender: "peer", member: MEMBER, timestamp: Date.now() - 60_000, via: "datalink" };
      await db.putMessage(message);
      const reaction = { id: message.id, e: "👍", n: 5 };
      expect(await t.node.reactions.receive(t.g, MEMBER, reaction)).toBe("applied");
      // Left: its rows go, then every way a group ends here comes by `groupHistoryGone`.
      await transact([STORES.messages], stores => { stores[STORES.messages].clear(); });
      t.node.groupHistoryGone(t.groupId);
      // Joined again by its link: the catch-up hands back the message, then the member's reaction to it.
      await db.putMessage(message);
      expect(await t.node.reactions.receive(t.g, MEMBER, reaction)).toBe("applied");
      expect((await db.getMessage(t.g, message.id))?.reactions?.[MEMBER]).toMatchObject({ e: "👍", n: 5 });
      // A copy of it from another hub is still the copy it is.
      expect(await t.node.reactions.receive(t.g, MEMBER, reaction)).toBe("stale");
    } finally {
      await t.node.shutdown();
    }
  });

  it("go with a deleted chat: what waited for its message is not kept for a chat under the same id", async () => {
    const t = await setup();
    try {
      const waiting = () => (t.node.reactions as unknown as { waiting: Map<string, unknown[]> }).waiting.get(t.chat) ?? [];
      expect(await t.node.reactions.receive(t.chat, "peer", { id: "Z".repeat(16), e: "👍", n: 3 })).toBe("waiting");
      expect(waiting()).toHaveLength(1);
      t.node.removeLink({ linkId: t.chat });
      expect(waiting()).toHaveLength(0);
    } finally {
      await t.node.shutdown();
    }
  });
});
