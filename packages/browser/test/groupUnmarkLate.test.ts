// covers: groups.catch-up, groups.community.catch-up, groups.mentions
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
import { MESH_GOSSIP_MS, loadMarksFromSummary, resolveSummaryMarks, unmark, type GroupMarks } from "../src/engine/groups";
import type { StoredGroup, StoredMessage } from "../src/shared/types";

/**
 * A group's unread and "@" when a newer line is deleted for everyone (or an edit takes my mention out of it) while an
 * older line that reached me late, after I last looked at the group, is still unread. The marks go back to when the
 * newest line still kept came, not to its written time, so the late line keeps the group unread with its "@", after a
 * restart too. With nothing late, the marks go back as before: the group is read again.
 */
async function groupOf(kind: "mesh" | "community", names: string[]): Promise<{ world: CommunityWorld; peers: Peer[]; id: string }> {
  const world = new CommunityWorld();
  vi.spyOn(Date, "now").mockImplementation(() => world.now);
  const [admin, ...rest] = names.map(name => world.add(name));
  const id = kind === "mesh" ? await admin.groups.create("Late", "mesh") : await admin.groups.create("Late");
  const link = await admin.groups.enableLink(id);
  for (const p of rest) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
  const peers = [admin, ...rest];
  // The engine refuses a copy of a line deleted for everyone (`storeNewMessage`): the world's store, as it does.
  for (const p of peers) {
    const store = p.host.storeMessage.bind(p.host);
    p.host.storeMessage = async (message, live, place) => p.groups.isRemoved(id, message.id) ? false : store(message, live, place);
  }
  await world.run(60_000);
  return { world, peers, id };
}

/** What the engine does with a line deleted for everyone (`forgetGroupMessage`): noted, the row gone, the marks back when it moved one. */
async function deleteForEveryone(peer: Peer, id: string, messageId: string): Promise<void> {
  const row = peer.messages.find(m => m.id === messageId)!;
  const moved = peer.groups.movedMarks(id, messageId);
  await peer.groups.removed(id, messageId);
  peer.messages.splice(peer.messages.indexOf(row), 1);
  if (moved) await peer.groups.unmark(id, row);
}

/** What an edit that takes my mention out does (`GroupEdits` then `unmentioned`): the row stays, its "@" goes back. */
async function mentionEditedOut(peer: Peer, id: string, messageId: string, text: string): Promise<void> {
  const row = peer.messages.find(m => m.id === messageId)!;
  Object.assign(row, { text, mentions: undefined, mentioned: undefined });
  await peer.groups.unmark(id, row, true);
}

const state = (world: CommunityWorld, peer: Peer, id: string, readAt: number) => {
  const view = world.view(peer, id)!;
  return { unread: (view.lastPeerMessageAt ?? 0) > readAt, mention: (view.lastMentionAt ?? 0) > readAt };
};

/** Alice and Bob cut apart: Alice's "@bob" line reaches Bob only through Carol, after Bob looked at the group (`readAt`). */
async function lateMention(): Promise<{ world: CommunityWorld; alice: Peer; bob: Peer; carol: Peer; id: string; bobKey: string; readAt: number }> {
  const { world, peers, id } = await groupOf("mesh", ["alice", "bob", "carol"]);
  const [alice, bob, carol] = peers;
  const bobKey = world.view(bob, id)!.myKey!;
  // A line Bob has read already.
  await carol.groups.send(id, "earlier line");
  await world.until(() => world.texts(bob, id).includes("earlier line"), MESH_GOSSIP_MS + 10_000);
  await world.run(2_000);
  world.cut = (a, b) => (a === alice && b === bob) || (a === bob && b === alice);
  await world.run(3_000);
  await alice.groups.send(id, "@bob late question", [{ k: bobKey, o: 0, l: 4 }]);
  await world.run(5_000);
  const readAt = world.now;
  expect(world.texts(bob, id)).not.toContain("@bob late question");
  await world.run(2_000);
  await world.until(() => world.texts(bob, id).includes("@bob late question"), MESH_GOSSIP_MS + 10_000);
  await world.run(5_000);
  expect(bob.messages.find(m => m.text === "@bob late question")!.timestamp).toBeLessThan(readAt);
  expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
  return { world, alice, bob, carol, id, bobKey, readAt };
}

/** Carol's newer line naming Bob, there with its "@". */
async function newerMention(world: CommunityWorld, carol: Peer, bob: Peer, id: string, bobKey: string, readAt: number): Promise<string> {
  const { messageId } = await carol.groups.send(id, "@bob newer line", [{ k: bobKey, o: 0, l: 4 }]);
  await world.until(() => world.texts(bob, id).includes("@bob newer line") && (world.view(bob, id)!.lastMentionAt ?? 0) > readAt, 60_000);
  await world.run(2_000);
  return messageId!;
}

/**
 * Alice cut off from everyone: her "@bob" line, written before Bob looked at the group (`readAt`), reaches him only
 * after Carol's newer "@bob" line came. `readNewer`: Bob looks again between the two arrivals (`readAgain`).
 */
async function lateAfterNewer(readNewer = false) {
  const { world, peers, id } = await groupOf("mesh", ["alice", "bob", "carol"]);
  const [alice, bob, carol] = peers;
  const bobKey = world.view(bob, id)!.myKey!;
  await carol.groups.send(id, "earlier line");
  await world.until(() => world.texts(bob, id).includes("earlier line"), MESH_GOSSIP_MS + 10_000);
  await world.run(2_000);
  world.cut = (a, b) => a === alice || b === alice;
  await world.run(3_000);
  await alice.groups.send(id, "@bob late question", [{ k: bobKey, o: 0, l: 4 }]);
  await world.run(5_000);
  const readAt = world.now;
  await world.run(2_000);
  const newer = await newerMention(world, carol, bob, id, bobKey, readAt);
  expect(world.texts(bob, id)).not.toContain("@bob late question");
  const readAgain = world.now;
  if (readNewer) await world.run(2_000);
  world.cut = null;
  await world.until(() => world.texts(bob, id).includes("@bob late question"), MESH_GOSSIP_MS + 60_000);
  await world.run(5_000);
  const late = bob.messages.find(m => m.text === "@bob late question")!;
  expect(late.timestamp).toBeLessThan(readAt);
  expect(state(world, bob, id, readNewer ? readAgain : readAt)).toEqual({ unread: true, mention: true });
  return { world, alice, bob, carol, id, bobKey, readAt, readAgain, newer, late: late.id };
}

/** Bob's app stops and starts again, once what it keeps is saved. */
async function restarted(world: CommunityWorld, bob: Peer): Promise<void> {
  await new Promise(r => setTimeout(r, 1_100));
  await world.restart(bob);
}

describe("a group line that reached me late, and a newer one taken back", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("with nothing taken back, the late line keeps the group unread with its \"@\"", async () => {
    const { world, bob, carol, id, bobKey, readAt } = await lateMention();
    await newerMention(world, carol, bob, id, bobKey, readAt);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
  });

  it("the newer line deleted for everyone: still unread with its \"@\", after a restart too", async () => {
    const { world, bob, carol, id, bobKey, readAt } = await lateMention();
    const newer = await newerMention(world, carol, bob, id, bobKey, readAt);
    await deleteForEveryone(bob, id, newer);
    expect(world.texts(bob, id)).not.toContain("@bob newer line");
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    // After the restart, another newer line deleted goes back to when the late line came again.
    const again = await newerMention(world, carol, bob, id, bobKey, readAt);
    await deleteForEveryone(bob, id, again);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
  });

  it("an edit takes my mention out of the newer line: the late line keeps its \"@\", after a restart too", async () => {
    const { world, bob, carol, id, bobKey, readAt } = await lateMention();
    const newer = await newerMention(world, carol, bob, id, bobKey, readAt);
    await mentionEditedOut(bob, id, newer, "newer line");
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
  });

  it("read after the late line came: deleting the newer line leaves the group read", async () => {
    const { world, bob, carol, id, bobKey } = await lateMention();
    const newer = await newerMention(world, carol, bob, id, bobKey, 0);
    await world.run(2_000);
    // Bob looks at the group now: both lines are there.
    const readAt = world.now;
    await world.run(2_000);
    await deleteForEveryone(bob, id, newer);
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
  });

  it("the late line deleted too: nothing it left keeps the group unread", async () => {
    const { world, bob, carol, id, bobKey, readAt } = await lateMention();
    const newer = await newerMention(world, carol, bob, id, bobKey, readAt);
    const late = bob.messages.find(m => m.text === "@bob late question")!.id;
    // The late line goes first (it moved no mark: the newer one did), then the newer one.
    await deleteForEveryone(bob, id, late);
    await deleteForEveryone(bob, id, newer);
    expect(world.texts(bob, id)).not.toContain("@bob late question");
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
  });

  it.each(["mesh", "community"] as const)("in a %s group with nothing late: the newest line deleted makes the group read again", async (kind) => {
    const { world, peers, id } = await groupOf(kind, ["alice", "bob"]);
    const [alice, bob] = peers;
    const bobKey = world.view(bob, id)!.myKey!;
    await alice.groups.send(id, "@bob earlier");
    await world.until(() => world.texts(bob, id).includes("@bob earlier"), MESH_GOSSIP_MS + 60_000);
    await world.run(5_000);
    const readAt = world.now;
    await world.run(5_000);
    const { messageId } = await alice.groups.send(id, "@bob newest", [{ k: bobKey, o: 0, l: 4 }]);
    await world.until(() => world.texts(bob, id).includes("@bob newest") && (world.view(bob, id)!.lastMentionAt ?? 0) > readAt, MESH_GOSSIP_MS + 60_000);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    await deleteForEveryone(bob, id, messageId!);
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: false, mention: false });
  });

  it("with nothing late, an edit that takes my mention out of the newest line takes the \"@\" away, and it stays unread", async () => {
    const { world, peers, id } = await groupOf("mesh", ["alice", "bob"]);
    const [alice, bob] = peers;
    const bobKey = world.view(bob, id)!.myKey!;
    await alice.groups.send(id, "@bob earlier", [{ k: bobKey, o: 0, l: 4 }]);
    await world.until(() => world.texts(bob, id).includes("@bob earlier"), MESH_GOSSIP_MS + 60_000);
    await world.run(5_000);
    const readAt = world.now;
    await world.run(5_000);
    const { messageId } = await alice.groups.send(id, "@bob newest", [{ k: bobKey, o: 0, l: 4 }]);
    await world.until(() => world.texts(bob, id).includes("@bob newest") && (world.view(bob, id)!.lastMentionAt ?? 0) > readAt, MESH_GOSSIP_MS + 60_000);
    await mentionEditedOut(bob, id, messageId!, "newest");
    expect(world.view(bob, id)!.lastMentionAt).toBeDefined();
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: false });
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: false });
  });

  it("in a community: a line caught up from the hub after I looked stays unread when a newer one is deleted, after a restart too", async () => {
    const { world, peers, id } = await groupOf("community", ["alice", "bob", "carol"]);
    const bob = peers.find(p => !p.groups.communities.isHub(id))!;
    const others = peers.filter(p => p !== bob);
    const author = others[0]!;
    world.cut = (a, b) => (a === bob && others.includes(b)) || (b === bob && others.includes(a));
    await world.run(3_000);
    await author.groups.send(id, "late line");
    await world.run(5_000);
    const readAt = world.now;
    world.cut = null;
    await world.until(() => world.texts(bob, id).includes("late line"), 3 * 60_000);
    await world.run(5_000);
    expect(bob.messages.find(m => m.text === "late line")!.timestamp).toBeLessThan(readAt);
    const { messageId } = await author.groups.send(id, "newer line");
    await world.until(() => world.texts(bob, id).includes("newer line"), 60_000);
    await world.run(2_000);
    await deleteForEveryone(bob, id, messageId!);
    expect(state(world, bob, id, readAt).unread).toBe(true);
    await new Promise(r => setTimeout(r, 1_100));
    await world.restart(bob);
    expect(state(world, bob, id, readAt).unread).toBe(true);
  });

  describe("the late line came after the newer one", () => {
    it("the newer line deleted for everyone after a restart: still unread with its \"@\"", async () => {
      const { world, bob, id, readAt, newer } = await lateAfterNewer();
      await restarted(world, bob);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
      await deleteForEveryone(bob, id, newer);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
      await restarted(world, bob);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    });

    it("an edit takes my mention out of the newer line after a restart: the late line keeps its \"@\"", async () => {
      const { world, bob, id, readAt, newer } = await lateAfterNewer();
      await restarted(world, bob);
      await mentionEditedOut(bob, id, newer, "newer line");
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
      await restarted(world, bob);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    });

    it("a line that names nobody, come between two restarts, leaves the late line's \"@\" where it was", async () => {
      const { world, alice, bob, id, readAt, newer } = await lateAfterNewer();
      await restarted(world, bob);
      await alice.groups.send(id, "plain line");
      await world.until(() => world.texts(bob, id).includes("plain line"), MESH_GOSSIP_MS + 10_000);
      await world.run(2_000);
      await restarted(world, bob);
      await deleteForEveryone(bob, id, newer);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    });

    it("the newest line deleted, a restart, then the newer one deleted: still unread with its \"@\"", async () => {
      const { world, bob, carol, id, bobKey, readAt, newer } = await lateAfterNewer();
      const { messageId: newest } = await carol.groups.send(id, "@bob newest line", [{ k: bobKey, o: 0, l: 4 }]);
      await world.until(() => world.texts(bob, id).includes("@bob newest line"), MESH_GOSSIP_MS + 10_000);
      await world.run(2_000);
      await deleteForEveryone(bob, id, newest!);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
      await restarted(world, bob);
      await deleteForEveryone(bob, id, newer);
      expect(state(world, bob, id, readAt)).toEqual({ unread: true, mention: true });
    });

    it("read before the late line came: the late line deleted after a restart leaves the group read", async () => {
      const { world, bob, id, readAgain, late } = await lateAfterNewer(true);
      await restarted(world, bob);
      expect(state(world, bob, id, readAgain)).toEqual({ unread: true, mention: true });
      await deleteForEveryone(bob, id, late);
      expect(state(world, bob, id, readAgain)).toEqual({ unread: false, mention: false });
      await restarted(world, bob);
      expect(state(world, bob, id, readAgain)).toEqual({ unread: false, mention: false });
    });
  });

  it.each(["whole", "paged"] as const)("read from the summary at the start (%s): the arrival stays under the late line that raised it", async (read) => {
    // The desktop's store starts a group (mesh or community) from its summary (`resolveSummaryMarks`), not its rows;
    // `paged`: the summary stopped short, on a record that never paged its history.
    const group = "g1", linkId = `group:${group}`;
    const late: StoredMessage = { linkId, id: "late", text: "@bob late", sender: "peer", timestamp: 10, via: "datalink", mentioned: true };
    const newer: StoredMessage = { linkId, id: "newer", text: "@bob newer", sender: "peer", timestamp: 20, via: "datalink", mentioned: true };
    let rows = [late, newer];
    const store = {
      getMessage: async (_: string, id: string) => rows.find(m => m.id === id),
      getMessages: async () => rows,
      getMessagePage: async () => ({ messages: rows, more: false }),
      putGroup: async () => {},
    };
    // Carol's line came at 25, the late one at 30: the record names the late one.
    const record = { id: group, came: { peer: 30, mention: 30, lastId: "late", peerId: "late", mentionId: "late", ...(read === "whole" && { scanned: true as const }) } } as StoredGroup;
    const summary: Parameters<typeof resolveSummaryMarks>[3] = read === "paged" ? { linkId, truncated: true } : { linkId, truncated: false, lastMessage: newer, lastPeerMessage: newer, lastMentionMessage: newer };
    const marks: GroupMarks = { lastMessageAt: new Map(), lastPeerMessageAt: new Map(), lastMentionAt: new Map(), by: new Map() };
    loadMarksFromSummary(marks, record, await resolveSummaryMarks(store, linkId, record, summary));
    expect(record.came).toMatchObject({ peerId: "late", mentionId: "late" });
    rows = [late];
    await unmark(marks, record, group, store, newer);
    expect(marks.lastPeerMessageAt.get(group)).toBe(30);
    expect(marks.lastMentionAt.get(group)).toBe(30);
    expect(record.came).toMatchObject({ peer: 30, mention: 30, peerId: "late", mentionId: "late" });
  });
});
