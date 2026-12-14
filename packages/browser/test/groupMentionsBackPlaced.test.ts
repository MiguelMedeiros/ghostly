import { afterEach, describe, expect, it, vi } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
import { MESH_GOSSIP_MS, type GroupMarks } from "../src/engine/groups";
import { LINE_ORDER_WAIT_MAX_MS, type GroupLineOrder } from "../src/engine/groupLineOrder";
// covers: groups.catch-up, groups.community.catch-up

/**
 * The "@"s a group's mark goes back to as each is taken back (`MentionsBack`) are kept newest first by the order they
 * moved the mark: a row placed anywhere but the end of the history (a catch-up's older line stored above, rows placed
 * again) breaks that order, and the next take-back reads the history again instead of trusting them.
 */
async function groupOf(kind: "mesh" | "community"): Promise<{ world: CommunityWorld; alice: Peer; bob: Peer; id: string; reads: () => number }> {
  const world = new CommunityWorld();
  vi.spyOn(Date, "now").mockImplementation(() => world.now);
  const [alice, bob] = ["alice", "bob"].map(name => world.add(name));
  const id = kind === "mesh" ? await alice.groups.create("Placed", "mesh") : await alice.groups.create("Placed");
  await bob.groups.joinByLink(await alice.groups.enableLink(id));
  await world.until(() => world.member(bob, id), 5 * 60_000);
  await world.run(60_000);
  // The whole history read (the world's store has no pages): what `unmark` reads when it trusts nothing kept.
  let read = 0;
  const getMessages = alice.store.getMessages.bind(alice.store);
  alice.store.getMessages = async linkId => { read++; return getMessages(linkId); };
  return { world, alice, bob, id, reads: () => read };
}

/** Bob names Alice, and the line comes to her. */
async function named(world: CommunityWorld, alice: Peer, bob: Peer, id: string, text: string): Promise<void> {
  await bob.groups.send(id, text, [{ k: world.view(alice, id)!.myKey!, o: 0, l: 6 }]);
  await world.until(() => world.texts(alice, id).includes(text), MESH_GOSSIP_MS + 60_000);
  await world.run(2_000);
}

/** The engine's marks: a private group's, or its communities'. */
const marksOf = (alice: Peer, kind: "mesh" | "community"): GroupMarks =>
  ((kind === "mesh" ? alice.groups : alice.groups.communities) as unknown as { marks: GroupMarks }).marks;

/** Bob edits Alice out of the line the "@" is on (`mentionOnly`): how often the take-back read the history. */
async function takeBack(alice: Peer, id: string, kind: "mesh" | "community", reads: () => number): Promise<number> {
  const row = alice.messages.find(m => m.id === marksOf(alice, kind).by.get(id)?.mention)!;
  const was = { ...row };
  delete row.mentioned;
  const before = reads();
  await alice.groups.unmark(id, was, true);
  return reads() - before;
}

/**
 * Two "@"s, the newest taken back (read once: the list starts), and a third: taking that one back goes to the one kept,
 * with no read, unless something placed a row elsewhere than the end meanwhile.
 */
async function primed(kind: "mesh" | "community") {
  const group = await groupOf(kind);
  const { world, alice, bob, id, reads } = group;
  await named(world, alice, bob, id, "@alice one");
  await named(world, alice, bob, id, "@alice two");
  expect(await takeBack(alice, id, kind, reads)).toBeGreaterThan(0);
  await named(world, alice, bob, id, "@alice three");
  return group;
}

/** Bob's next line misses Alice and comes by the catch-up after his later one: `placeAbove` gives it a place, or not. */
async function lateLine(world: CommunityWorld, alice: Peer, bob: Peer, id: string): Promise<void> {
  let lost = false;
  world.drop = (from, to, frame) => { if (!lost && from === bob && to === alice && frame.t === "group-msg") return (lost = true); return false; };
  await bob.groups.send(id, "@alice late", [{ k: world.view(alice, id)!.myKey!, o: 0, l: 6 }]);
  await world.run(1_000);
  await bob.groups.send(id, "bob after");
  await world.until(() => world.texts(alice, id).includes("@alice late"), MESH_GOSSIP_MS + 60_000);
  await world.run(30_000);
}

describe("a group's \"@\"s kept for take-backs", { timeout: 120_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["mesh", "community"] as const)("in a %s group, with every row placed at the end: the next take-back reads nothing", async kind => {
    const { alice, id, reads } = await primed(kind);
    expect(await takeBack(alice, id, kind, reads)).toBe(0);
  });

  it("in a private group, a catch-up's older line that names me stored above a later one: the next take-back reads", async () => {
    const { world, alice, bob, id, reads } = await primed("mesh");
    await lateLine(world, alice, bob, id);
    const texts = world.texts(alice, id);
    expect(texts.indexOf("@alice late")).toBeLessThan(texts.indexOf("bob after"));
    expect(await takeBack(alice, id, "mesh", reads)).toBeGreaterThan(0);
  });

  it("in a private group, rows placed again below an older line with no room above: the next take-back reads", async () => {
    const { world, alice, bob, id, reads } = await primed("mesh");
    let placed = 0;
    const placeAgain = alice.host.placeAgain!;
    alice.host.placeAbove = async () => undefined;
    alice.host.placeAgain = async (linkId, ids) => { placed++; await placeAgain(linkId, ids); };
    await lateLine(world, alice, bob, id);
    expect(placed).toBeGreaterThan(0);
    const texts = world.texts(alice, id);
    expect(texts.indexOf("@alice late")).toBeLessThan(texts.indexOf("bob after"));
    expect(await takeBack(alice, id, "mesh", reads)).toBeGreaterThan(0);
  });

  it("in a community, a line of the history placed again below an older message: the next take-back reads", async () => {
    const { world, alice, id, reads } = await primed("community");
    let placed = 0;
    const placeAgain = alice.host.placeAgain!;
    alice.host.placeAgain = async (linkId, ids) => { placed++; await placeAgain(linkId, ids); };
    // A catch-up's commit came before a message of the epoch before it (as the engine's handlers place them): the line
    // goes below the message once the catch-up settles.
    const order = (alice.groups.communities as unknown as { lineOrder: GroupLineOrder }).lineOrder, linkId = `group:${id}`;
    order.placing(linkId, { id: "event:line", epoch: 1_000, line: true }, world.now)(true);
    order.placing(linkId, { id: "older", epoch: 0, line: false }, world.now)(true);
    await world.run(LINE_ORDER_WAIT_MAX_MS + 5_000);
    expect(placed).toBe(1);
    expect(await takeBack(alice, id, "community", reads)).toBeGreaterThan(0);
  });
});
