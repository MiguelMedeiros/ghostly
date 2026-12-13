// covers: groups.protocol.pins
import { afterEach, describe, expect, it, vi } from "vitest";
import { PIN_LIMITS, pinIsNewer, type GroupPinFrame, type WirePin } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";

/*
 * WISP 902 § Pinned message: a member takes at most 10 pin frames from one edge in 10 seconds. Every member passes each
 * pin it takes on over its other edges, so a quick burst fills every edge's window at once, and the last pin or unpin of
 * it was dropped on every edge and never said again: the others showed the one before it until an edge opened or someone
 * pinned again. The host does what node.ts does: receiveGroupPin (roster, pinIsNewer, setPin, pass on to the other
 * edges) and sendGroupPinFrame when an edge opens; each frame a member says is counted per edge.
 */
const said = new Map<string, number>();
const sendPin = (peer: Peer, groupId: string, to: string) => {
  const pin = peer.groups.pinToSay(groupId), edge = peer.host.edges(groupId).get(to);
  if (!pin?.k || !pin.sig || !edge) return;
  const frame: GroupPinFrame = { t: "group-pin", g: groupId, id: pin.id, n: pin.n, k: pin.k, sig: pin.sig };
  try { peer.host.sendOnLink(edge, frame as never); } catch { return; /* said when it opens */ }
  const key = `${peer.name} > ${to}`;
  said.set(key, (said.get(key) ?? 0) + 1);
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

describe("a quick burst of pins in a private group", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); said.clear(); });

  it("every member ends on the burst's last pin, and no edge carries more than the burst once", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob, carol] = ["alice", "bob", "carol"].map(n => addPeer(world, n));
    const id = await alice.groups.create("Crew", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(60_000);
    await bob.groups.send(id, "meet at 9");
    await world.run(10_000);
    const messageId = bob.messages.find(m => m.text === "meet at 9")!.id;
    said.clear();
    // Bob pins and unpins it 11 times within a couple of seconds, ending pinned: one past every edge's window.
    const toggles = PIN_LIMITS.receive + 1;
    for (let i = 0; i < toggles; i++) {
      await pin(world, bob, id, i % 2 === 0 ? messageId : "");
      await world.run(200, 200);
    }
    expect(bob.groups.pinOf(id)?.id).toBe(messageId);
    await world.run(20_000);
    const shown = [alice, bob, carol].map(p => p.groups.view(id)?.pin?.id ?? "");
    expect(shown).toEqual([messageId, messageId, messageId]);
    // Nothing is said again for it: a member reads the newest frame its window held, and passes it on as any pin.
    for (const [edge, count] of said) expect(count, edge).toBeLessThanOrEqual(toggles);
  });
});
