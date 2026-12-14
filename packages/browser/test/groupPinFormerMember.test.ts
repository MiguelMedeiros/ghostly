import { afterEach, describe, expect, it, vi } from "vitest";
import { pinIsNewer, type GroupPinFrame, type WirePin } from "@ghostly/core";
import { myPin } from "../src/engine/pins";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.protocol.pins

/*
 * WISP 902 § Pinned message: when k leaves the roster, each member drops the pin it shows by k, and the group has none
 * until the next one. A member away when k replaced the pin still holds the older one and says it on every edge that
 * opens: it must not come back. The host does what node.ts does: receiveGroupPin (roster, pinIsNewer, setPin, pass on
 * to the other edges) and sendGroupPinFrame when an edge opens.
 */
const sendPin = (peer: Peer, groupId: string, to: string) => {
  const pin = peer.groups.pinToSay(groupId), edge = peer.host.edges(groupId).get(to);
  if (!pin?.k || !pin.sig || !edge) return;
  const frame: GroupPinFrame = { t: "group-pin", g: groupId, id: pin.id, n: pin.n, k: pin.k, sig: pin.sig };
  try { peer.host.sendOnLink(edge, frame as never); } catch { /* said when it opens */ }
};

function addPeer(world: CommunityWorld, name: string): Peer {
  return world.add(name, peer => ({
    edgeUp: (groupId: string, key: string) => sendPin(peer, groupId, key),
    groupPin: async (groupId: string, from: string, { member, pin, frame }: { member: string; pin: WirePin; frame: GroupPinFrame }) => {
      const view = peer.groups.views().find(g => g.id === groupId);
      if (!view?.myKey || view.status !== "active" || !view.members.some(m => m.key === member)) return;
      if (!pinIsNewer(peer.groups.pinOf(groupId), pin)) return;
      if (!await peer.groups.setPin(groupId, { id: pin.id, n: pin.n, by: member === view.myKey ? "me" : member, at: world.now, k: frame.k, sig: frame.sig })) return;
      for (const key of peer.host.edges(groupId).keys()) if (key !== from && key !== member) sendPin(peer, groupId, key);
    },
  }) as never);
}

async function pin(world: CommunityWorld, peer: Peer, groupId: string, id: string) {
  const wire = { id, n: Math.max(world.now, (peer.groups.pinOf(groupId)?.n ?? 0) + 1) };
  const frame = peer.groups.pinFrame(groupId, wire)!;
  await peer.groups.setPin(groupId, { ...wire, by: "me", at: world.now, k: frame.k, sig: frame.sig });
  for (const key of peer.host.edges(groupId).keys()) sendPin(peer, groupId, key);
}

describe("a private group's pin after its pinner leaves", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  for (const replaced of ["pinned", "unpinned"] as const) {
    it(`a member away while the one who left ${replaced} brings no older pin back`, async () => {
      const world = new CommunityWorld();
      vi.spyOn(Date, "now").mockImplementation(() => world.now);
      const [alice, bob, carol, dave] = ["alice", "bob", "carol", "dave"].map(n => addPeer(world, n));
      const id = await alice.groups.create("Trip", "mesh");
      const link = await alice.groups.enableLink(id);
      for (const p of [bob, carol, dave]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
      await world.run(60_000);
      await alice.groups.send(id, "old plan: meet at 9");
      await bob.groups.send(id, "new plan: meet at 10");
      await world.run(10_000);
      const row = (p: Peer, text: string) => p.messages.find(m => m.text === text)!.id;
      await pin(world, alice, id, row(alice, "old plan: meet at 9"));
      await world.run(10_000);
      expect(dave.groups.pinOf(id)?.id).toBeTruthy();
      // Dave goes away; Bob replaces the pin (or unpins it), then leaves the group.
      world.cut = (a, b) => a === dave || b === dave;
      await world.run(5_000);
      await pin(world, bob, id, replaced === "pinned" ? row(bob, "new plan: meet at 10") : "");
      await world.run(10_000);
      await bob.groups.leave(id);
      await world.run(30_000);
      for (const p of [alice, carol]) expect(p.groups.pinOf(id)?.id ?? "").toBe("");
      world.cut = null;
      await world.run(120_000);
      // Dave too: the unpin the others hold is said to him as theirs, so he drops the older pin he kept.
      for (const p of [alice, carol, dave]) expect(p.groups.pinOf(id)?.id ?? "").toBe("");
    });
  }

  it("a member who pins the message already pinned takes nothing over: the pin stays when they leave", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob, carol] = ["alice", "bob", "carol"].map(n => addPeer(world, n));
    const id = await alice.groups.create("Crew", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(60_000);
    await alice.groups.send(id, "meet at 9");
    await world.run(10_000);
    // As pinMessage does: myPin on what the peer shows, then signed and sent unless nothing changes.
    const pinFrom = async (p: Peer) => {
      const current = p.groups.pinOf(id), messageId = p.messages.find(m => m.text === "meet at 9")!.id;
      const made = await myPin({ messages: async chat => p.messages.filter(m => m.linkId === chat) }, `group:${id}`, messageId, false, current, world.now);
      if ("error" in made) throw new Error(made.error);
      if ("already" in made) return;
      const frame = p.groups.pinFrame(id, made)!;
      await p.groups.setPin(id, { ...made, k: frame.k, sig: frame.sig });
      for (const key of p.host.edges(id).keys()) sendPin(p, id, key);
    };
    await pinFrom(alice);
    await world.run(10_000);
    const pinned = alice.groups.pinOf(id)!;
    expect(carol.groups.pinOf(id)).toMatchObject({ id: pinned.id, n: pinned.n });
    await world.run(1_000);
    await pinFrom(carol);
    await world.run(10_000);
    for (const p of [alice, bob]) expect(p.groups.pinOf(id)).toMatchObject({ id: pinned.id, n: pinned.n });
    await carol.groups.leave(id);
    await world.run(30_000);
    for (const p of [alice, bob]) expect(p.groups.pinOf(id)?.id).toBe(pinned.id);
  });
});

describe("a member away while a former member replaced the pin", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  /** Alice pins the old plan; Dave goes away; Bob pins the new plan (`dave` lets Dave pin one of his own meanwhile). */
  async function replacedWhileAway(dave?: "pins") {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const peers = ["alice", "bob", "carol", "dave"].map(n => addPeer(world, n));
    const [alice, bob, , away] = peers;
    const id = await alice.groups.create("Trip", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const p of peers.slice(1)) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(60_000);
    await alice.groups.send(id, "old plan: meet at 9");
    await bob.groups.send(id, "new plan: meet at 10");
    await away.groups.send(id, "dave's plan: meet at 11");
    await world.run(10_000);
    await pin(world, alice, id, rowOf(alice, "old plan: meet at 9"));
    await world.run(10_000);
    world.cut = (a, b) => a === away || b === away;
    await world.run(5_000);
    await pin(world, bob, id, rowOf(bob, "new plan: meet at 10"));
    await world.run(10_000);
    if (dave) { await pin(world, away, id, rowOf(away, "dave's plan: meet at 11")); await world.run(5_000); }
    return { world, id, peers };
  }
  const rowOf = (p: Peer, text: string) => p.messages.find(m => m.text === text)!.id;
  const shown = (world: CommunityWorld, p: Peer, id: string) => {
    const pinned = world.view(p, id)?.pin;
    return pinned?.id ? p.messages.find(m => m.id === pinned.id)?.text ?? pinned.id : "none";
  };

  for (const how of ["leaves", "is removed"] as const) {
    it(`Bob ${how}: Dave, back, shows no pin like the others, and still none after a restart`, async () => {
      const { world, id, peers: [alice, bob, carol, dave] } = await replacedWhileAway();
      if (how === "leaves") await bob.groups.leave(id);
      else await alice.groups.remove(id, world.view(bob, id)!.myKey!);
      await world.run(30_000);
      world.cut = null;
      for (const t of [30_000, 90_000, 480_000]) {
        await world.run(t);
        expect([alice, carol, dave].map(p => shown(world, p, id))).toEqual(["none", "none", "none"]);
      }
      await world.restart(dave);
      await world.run(120_000);
      expect([alice, carol, dave].map(p => shown(world, p, id))).toEqual(["none", "none", "none"]);
      // Said by a member still here, signed by them: Dave keeps it as theirs, at the number Bob's pin had.
      const kept = dave.groups.pinOf(id)!, unpin = alice.groups.pinOf(id)!;
      expect(kept).toMatchObject({ id: "", n: unpin.n });
      expect([world.view(alice, id)!.myKey, world.view(carol, id)!.myKey]).toContain(kept.k);
    });
  }

  it("Bob stays: everyone shows his pin, as before", async () => {
    const { world, id, peers: [alice, , carol, dave] } = await replacedWhileAway();
    world.cut = null;
    await world.run(120_000);
    expect([alice, carol, dave].map(p => shown(world, p, id))).toEqual(Array(3).fill("new plan: meet at 10"));
  });

  it("an unpin said for Bob does not take away a newer pin Dave made while away", async () => {
    const { world, id, peers: [alice, bob, carol, dave] } = await replacedWhileAway("pins");
    await bob.groups.leave(id);
    await world.run(30_000);
    world.cut = null;
    await world.run(120_000);
    expect([alice, carol, dave].map(p => shown(world, p, id))).toEqual(Array(3).fill("dave's plan: meet at 11"));
  });

  it("an unpin said for Bob whose signature does not hold is refused: Dave keeps what he showed", async () => {
    const { world, id, peers: [, bob, carol, dave] } = await replacedWhileAway();
    await bob.groups.leave(id);
    await world.run(30_000);
    // Every pin frame to Dave has its signature broken on the way (same length and alphabet).
    world.drop = (_from, to, frame) => {
      if (to === dave && frame.t === "group-pin" && typeof frame.sig === "string") frame.sig = (frame.sig[0] === "A" ? "B" : "A") + frame.sig.slice(1);
      return false;
    };
    world.cut = null;
    await world.run(120_000);
    expect(shown(world, dave, id)).toBe("old plan: meet at 9");
    expect(shown(world, carol, id)).toBe("none");
  });
});

describe("a private group's pin of a message deleted for everyone", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("a member let in after the pinned message was deleted for everyone shows no pin either", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob, carol] = ["alice", "bob", "carol"].map(n => addPeer(world, n));
    const id = await alice.groups.create("Trip", "mesh");
    const link = await alice.groups.enableLink(id);
    await bob.groups.joinByLink(link);
    await world.until(() => world.member(bob, id), 5 * 60_000);
    await world.run(60_000);
    await bob.groups.send(id, "meet at 9");
    await world.run(10_000);
    const messageId = alice.messages.find(m => m.text === "meet at 9")!.id;
    await pin(world, alice, id, messageId);
    await world.run(10_000);
    expect(bob.groups.pinOf(id)?.id).toBe(messageId);
    // Bob deletes it for everyone, as forgetGroupMessage does on each side: noted as removed, its row gone.
    for (const p of [alice, bob]) {
      await p.groups.removed(id, messageId);
      p.messages.splice(p.messages.findIndex(m => m.id === messageId), 1);
    }
    for (const p of [alice, bob]) expect(p.groups.view(id)?.pin?.id ?? "").toBe("");
    await carol.groups.joinByLink(link);
    await world.until(() => world.member(carol, id), 5 * 60_000);
    await world.run(120_000);
    for (const p of [alice, bob, carol]) expect(p.groups.view(id)?.pin?.id ?? "").toBe("");
  });

  it("a member away while a newer pin's message was deleted for everyone drops the older pin it kept", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob, carol, dave] = ["alice", "bob", "carol", "dave"].map(n => addPeer(world, n));
    const id = await alice.groups.create("Trip", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol, dave]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(60_000);
    await alice.groups.send(id, "old plan: meet at 9");
    await world.run(10_000);
    const row = (p: Peer, text: string) => p.messages.find(m => m.text === text)!.id;
    const older = row(alice, "old plan: meet at 9");
    await pin(world, alice, id, older);
    await world.run(10_000);
    expect(dave.groups.view(id)?.pin?.id).toBe(older);
    // Dave goes away; Bob pins a new message, then it is deleted for everyone, as forgetGroupMessage does on each side.
    world.cut = (a, b) => a === dave || b === dave;
    await world.run(5_000);
    await bob.groups.send(id, "new plan: meet at 10");
    await world.run(10_000);
    const newer = row(bob, "new plan: meet at 10");
    await pin(world, bob, id, newer);
    await world.run(10_000);
    for (const p of [alice, carol]) expect(p.groups.pinOf(id)?.id).toBe(newer);
    for (const p of [alice, bob, carol]) {
      await p.groups.removed(id, newer);
      const at = p.messages.findIndex(m => m.id === newer);
      if (at >= 0) p.messages.splice(at, 1);
    }
    for (const p of [alice, bob, carol]) expect(p.groups.view(id)?.pin?.id ?? "").toBe("");
    // Dave comes back and gets the deletion too: the newer state, nothing pinned, reaches him over the edges that open.
    world.cut = null;
    await dave.groups.removed(id, newer);
    await world.run(180_000);
    const shown = [alice, bob, carol, dave].map(p => p.groups.view(id)?.pin?.id ?? "");
    expect(shown).toEqual(["", "", "", ""]);
  });
});
