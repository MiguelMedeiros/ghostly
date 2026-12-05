// covers: groups.reactions, groups.hubs
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupSession, REACTION_LIMITS, type WireReaction } from "@ghostly/core";
import { Reactions } from "../src/engine/reactions";
import type { StoredMessage } from "../src/shared/types";
import { CommunityWorld, type Peer } from "./communityWorld";

/**
 * A member's reaction in a private group on hubs is counted as taken (`MeshHubs.tookReaction`, so a hub's later copy
 * of it is dropped before its signature is checked) only once the reactions store showed it or found it a copy. One
 * that waited for room, then for its message, and was let go unshown is shown when a hub says it again as an edge
 * opens. Before, it was counted as it came: that later copy was dropped unchecked, and members that reach the author
 * only through hubs never saw it until a restart.
 *
 * On headless engines (the real `Groups`, `MeshHubs`, `GroupSession`; links in memory, simulated clock), each peer's
 * `groupReaction` wired to a real `Reactions` store over its history, as `GroupOps.receiveGroupReaction` wires it.
 */

const stores = new Map<Peer, Reactions>();

function storeFor(world: CommunityWorld, peer: Peer): Reactions {
  const row = (chat: string, id: string) => peer.messages.findIndex(m => m.linkId === chat && m.id === id);
  return new Reactions({
    messages: async chat => peer.messages.filter(m => m.linkId === chat),
    message: async (chat, id) => peer.messages[row(chat, id)],
    patch: async (chat, id, change) => {
      const at = row(chat, id);
      if (at < 0) return undefined;
      const next = change(peer.messages[at]!);
      if (next) peer.messages[at] = { ...peer.messages[at]!, ...next };
      return peer.messages[at];
    },
    changed: () => {},
    now: () => world.now,
  });
}

/** Three members of a private group (admin, reactor, taker), all online; the admin's edge carries hubs' copies to the taker. */
async function setup() {
  const world = new CommunityWorld();
  const hooks = (p: Peer) => ({
    // As `GroupOps.receiveGroupReaction`.
    groupReaction: (g: string, member: string, r: WireReaction) => stores.get(p)!.receiveInGroup(`group:${g}`, member, r),
    groupReactionWaits: (g: string, member: string, r: WireReaction) => stores.get(p)!.waits(`group:${g}`, member, r),
  });
  const admin = world.add("admin", hooks, { staysOnline: true });
  const id = await admin.groups.create("Reactions", "mesh");
  const link = await admin.groups.enableLink(id);
  const peers = [admin];
  for (const name of ["reactor", "taker"]) {
    const p = world.add(name, hooks);
    await p.groups.joinByLink(link);
    await world.until(() => world.member(p, id), 5 * 60_000, 500);
    peers.push(p);
  }
  for (const p of peers) stores.set(p, storeFor(world, p));
  await world.until(() => peers.every(p => world.view(p, id)!.members.length === 3 && world.view(p, id)!.members.every(m => m.online)), 5 * 60_000, 1000);
  const [, reactor, taker] = peers as [Peer, Peer, Peer];
  const keyOf = (p: Peer) => world.view(p, id)!.myKey!;
  const hubKey = keyOf(admin), reactorKey = keyOf(reactor), chat = `group:${id}`;
  const message = (i: number): StoredMessage => ({ linkId: chat, id: `${hubKey}:0:${i}`, text: `line ${i}`, sender: "peer", member: hubKey, timestamp: world.now, via: "datalink" });
  /** The reactor's reaction as a hub passes it on (`group-reacted`), signed by the reactor, to the taker. */
  const pass = (wire: WireReaction) => taker.groups.handleEdgeFrame(id, hubKey, { t: "group-reacted", g: id, ...wire, ...reactor.groups.signReaction(id, wire) });
  const shown = (i: number) => taker.messages.find(m => m.linkId === chat && m.id === message(i).id)?.reactions?.[reactorKey];
  /** The message comes once what waited for it was let go (`REACTION_LIMITS.bufferMs`). */
  const tooLate = async (i: number) => {
    await world.run(REACTION_LIMITS.bufferMs + 60_000, 30_000);
    taker.messages.push(message(i));
    await stores.get(taker)!.stored(message(i));
  };
  return { world, taker, message, pass, shown, tooLate };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); stores.clear(); });

describe("a member's reaction taken through hubs", () => {
  it("that waited and was let go unshown, is shown when a hub says it again; a copy of one shown is still dropped unchecked", async () => {
    const { world, taker, message, pass, shown, tooLate } = await setup();
    // The reactor's window at the taker is full: the next one waits for room.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let i = 0; i < REACTION_LIMITS.receive; i++) {
      taker.messages.push(message(i));
      await pass({ id: message(i).id, e: "👍", n: 1 });
    }
    expect(Array.from({ length: REACTION_LIMITS.receive }, (_, i) => shown(i)?.e)).toEqual(Array(REACTION_LIMITS.receive).fill("👍"));
    const late = { id: message(99).id, e: "🎉", n: 1 };
    await pass(late);
    // Its window has room again, but its message is not here yet: it waits for it, and the message comes too late.
    await world.run(REACTION_LIMITS.windowMs + 1_000);
    await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs + 1_000);
    await tooLate(99);
    expect(shown(99)).toBeUndefined();

    // A hub says its kept reactions again as an edge to it opens: that copy is checked, and the reaction shows.
    const checks = vi.spyOn(GroupSession.prototype, "signedReaction");
    await pass(late);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(shown(99)).toMatchObject({ e: "🎉", n: 1 });
    // Now taken: one more copy of it, and of one shown before, is dropped before its signature costs a check.
    checks.mockClear();
    await pass(late);
    await pass({ id: message(0).id, e: "👍", n: 1 });
    expect(checks).not.toHaveBeenCalled();
  }, 180_000);

  it("a second hub's copy of one still waiting for its message does not count it as taken either", async () => {
    const { message, pass, shown, tooLate } = await setup();
    const early = { id: message(7).id, e: "👍", n: 3 };
    // Both hubs' copies come before the message: the first waits, the second is a copy of the one that waits.
    await pass(early);
    await pass(early);
    await tooLate(7);
    expect(shown(7)).toBeUndefined();
    // Let go unshown: a hub's copy after that is still read, not dropped as one already taken, and the reaction shows.
    const checks = vi.spyOn(GroupSession.prototype, "signedReaction");
    await pass(early);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(shown(7)).toMatchObject({ e: "👍", n: 3 });
  }, 180_000);

  it("a hub's copy of one still waiting for its message, or for room, is dropped before its signature is checked", async () => {
    const { world, taker, message, pass, shown } = await setup();
    const checks = vi.spyOn(GroupSession.prototype, "signedReaction");
    // Reactions to messages not here: each hub says them again as an edge to it opens, while the first copies wait.
    const early = Array.from({ length: 5 }, (_, i) => ({ id: message(200 + i).id, e: "👍", n: 1 }));
    for (let copy = 0; copy < 4; copy++) for (const r of early) await pass(r);
    expect(checks).toHaveBeenCalledTimes(early.length);
    // One past the window waits for room: its copies change nothing either.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let i = 0; i < REACTION_LIMITS.receive; i++) {
      taker.messages.push(message(i));
      await pass({ id: message(i).id, e: "🎉", n: 1 });
    }
    checks.mockClear();
    taker.messages.push(message(300));
    const held = { id: message(300).id, e: "🎉", n: 2 };
    for (let copy = 0; copy < 3; copy++) await pass(held);
    expect(checks).toHaveBeenCalledTimes(1);
    // A newer number is not a copy: it is checked.
    await pass({ ...held, n: 3 });
    expect(checks).toHaveBeenCalledTimes(2);
    await world.run(REACTION_LIMITS.windowMs + 1_000);
    await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs + 1_000);
    expect(shown(300)).toMatchObject({ e: "🎉", n: 3 });
  }, 180_000);
});
