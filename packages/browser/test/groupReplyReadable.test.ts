import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GroupSession, createIdentity } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { StoredMessage } from "../src/shared/types";

// covers: groups.protocol.replies

/*
 * A member's reply in a private group names its original by id (WISP 902 § Replies). The original is looked up here only
 * when the reply's author could read it: one from before that author was let in keeps the wire's line, not found here.
 */

beforeEach(async () => {
  await transact([STORES.settings, STORES.links, STORES.messages, STORES.groups], (s) => { for (const name of [STORES.settings, STORES.links, STORES.messages, STORES.groups]) s[name].clear(); });
});

type Session = { myKey: string; admit(key: string, now?: number): Promise<unknown> };

/** A group of mine: Bob let in at epoch 1, Mallory at epoch 2; a line of Bob's under each of those epochs. */
async function group() {
  const state = GroupSession.create("G", 1_000);
  await db.putGroup({ id: state.id, createdAt: state.createdAt, state });
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() } as never, { automaticWallets: false });
  const groups = node["groups"] as unknown as { load(): Promise<void>; sessions: Map<string, Session> };
  await groups.load();
  const session = groups.sessions.get(state.id)!;
  const bob = createIdentity().pubKeyZ32, mallory = createIdentity().pubKeyZ32, linkId = `group:${state.id}`;
  await session.admit(bob, 2_000);
  await session.admit(mallory, 3_000);
  const line = (id: string, text: string, timestamp: number): StoredMessage => ({ linkId, id, text, sender: "peer", member: bob, timestamp, via: "datalink" });
  await node["storeMessage"](line(`${bob}:1:1`, "before Mallory came", 2_500));
  await node["storeMessage"](line(`${bob}:2:1`, "after Mallory came", 3_500));
  const reply = (member: string, id: string, original: string): StoredMessage =>
    ({ linkId, id, text: "@bot say what it says", sender: "peer", member, timestamp: 4_000, via: "datalink", replyTo: { id: original, snippet: "what the wire said", member: bob } });
  return { node, bob, mallory, reply };
}

describe("a group reply's original, by what its author could read", () => {
  it("is not looked up for a member let in after it: the reply keeps the wire's line", async () => {
    const g = await group();
    const resolved = await g.node.resolveReply(g.reply(g.mallory, `${g.mallory}:2:1`, `${g.bob}:1:1`));
    expect(resolved.replyTo).toEqual({ id: `${g.bob}:1:1`, snippet: "what the wire said", member: g.bob });
    expect(resolved.replyTo?.messageId).toBeUndefined();
  });

  it("is found for a member that was in its epoch", async () => {
    const g = await group();
    const late = await g.node.resolveReply(g.reply(g.mallory, `${g.mallory}:2:2`, `${g.bob}:2:1`));
    expect(late.replyTo).toMatchObject({ snippet: "after Mallory came", messageId: `${g.bob}:2:1`, member: g.bob });
    const own = await g.node.resolveReply(g.reply(g.bob, `${g.bob}:2:2`, `${g.bob}:1:1`));
    expect(own.replyTo).toMatchObject({ snippet: "before Mallory came", messageId: `${g.bob}:1:1`, member: g.bob });
  });
});
