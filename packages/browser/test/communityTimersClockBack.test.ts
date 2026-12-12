import { afterEach, describe, expect, it } from "vitest";
import { createIdentity } from "@ghostly/core";
import { Communities } from "../src/engine/community";
import { CommunityWorld, sameRun, seededRandom } from "./communityWorld";
// covers: groups.community.leave, groups.protocol.community-topology, groups.community.remove

/**
 * A community's engine paces what it does again by when it last did it, read on the device's wall clock: my leave said
 * again while no commit took it (`leftMoved`), the fast looks of an admission's links (`keepLooking`), the look at
 * another hub past one that may not pass the chain on (`lookPast`), the farewell to a member the chain took out
 * (`sayFarewell`). Set back (an automatic time correction, a wrong date put right), that last time was "in the future":
 * each stayed shut for as long as the clock went back. All on the engine's own clock (`tick(now)`), never real time.
 */
const HOUR = 60 * 60_000;
const T0 = Date.UTC(2026, 11, 12, 12);

interface Inner {
  time: number;
  keepLooking(groupId: string, live: object, now: number): Promise<void>;
  lookPast(groupId: string, live: object, others: object[], kept: string[], now: number): Promise<void>;
  sayFarewell(groupId: string, live: object, key: string, sync: Record<string, unknown>): void;
  endFarewells(live: object, now: number): void;
}
const engine = (host: object): Inner => new Communities({ edges: () => new Map(), entries: () => new Map(), linkReady: () => false, ...host } as never, {} as never) as unknown as Inner;

describe("a community's timers after the device clock is set back", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it.each([0, HOUR])("set back %i ms: a leave lost on the wire is said again, and the member is out within a minute", async back => {
    const world = new CommunityWorld(undefined, null, seededRandom(11));
    restore = sameRun(world, 11);
    const peers = ["admin", "bob", "carol", "dave"].map(n => world.add(n));
    const [admin, bob] = peers, stay = peers.filter(p => p !== bob);
    const id = await admin.groups.create("Leave");
    const link = await admin.groups.enableLink(id);
    for (const p of peers.slice(1)) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.until(() => peers.every(p => world.view(p, id)?.members.length === 4), 5 * 60_000);
    await world.run(20_000);
    const bobKey = world.view(bob, id)!.myKey!;
    let said = 0;
    // Bob's leave, said as he presses Leave, is lost on the wire; what he says after goes through.
    world.drop = (from, _to, frame) => {
      if (from !== bob || (frame.t !== "group-leave" && frame.t !== "group-bye") || (frame.s !== undefined && frame.s !== bobKey)) return false;
      return !said++;
    };
    await bob.groups.leave(id);
    bob.clock = (bob.clock ?? 0) - back;
    await world.run(60_000);
    const what = stay.map(p => `${p.name}: n=${world.view(p, id)?.members.length}`).join(" | ") + ` said=${said}`;
    expect(said, what).toBeGreaterThanOrEqual(2);
    for (const p of stay) expect(world.view(p, id)!.members.map(m => m.key), what).not.toContain(bobKey);
  });

  it.each([0, HOUR])("set back %i ms: an admission's link not up yet is told to look fast again every 20 s", async back => {
    let t = 0;
    const at: number[] = [];
    const c = engine({ expectPeer: () => at.push(t), entries: () => new Map([["joiner", "entry:1"]]) });
    const live = { lastRearm: 0, awaited: new Map(), pendingEntries: new Map([["joiner", T0]]) };
    await c.keepLooking("g", live, T0);
    for (t = 1; t <= 60; t++) await c.keepLooking("g", live, T0 - back + t * 1_000);
    expect(at).toEqual(back ? [0, 1, 21, 41] : [0, 20, 40, 60]);
  });

  it.each([0, HOUR])("set back %i ms: a member whose head is ahead of its hub looks at another hub once that lasts", async back => {
    const c = engine({});
    const [me, mine, other] = [0, 1, 2].map(() => createIdentity().pubKeyZ32);
    const live: { tipCheck?: unknown; head: { e: number } } & Record<string, unknown> = {
      session: { myKey: me, epoch: 1, admin: mine, wasRemoved: () => false, state: { pendingLeaves: [] } },
      head: { e: 1 }, beaconAt: 0, tipCheckedAt: T0, hubsAvoided: new Map(),
    };
    // Its last look ended at T0; then the head names a newer epoch than mine, which my hub does not pass on.
    live.head = { e: 2 };
    let first = 0;
    for (let t = 1; t <= 400 && !first; t++) {
      const now = T0 - back + t * 1_000;
      await c.lookPast("g", live, [{ key: other, ts: now, load: 0 }], [mine], now);
      if (live.tipCheck) first = t;
    }
    // Ahead for 45 s; and not again within 5 minutes of the last look, which was before the clock went back.
    expect(first).toBe(back ? 46 : 300);
  });

  it.each([0, HOUR])("set back %i ms: a member the chain took out, asking every second, is told every 10 s", async back => {
    let t = 0;
    const sent: number[] = [];
    const c = engine({ edges: () => new Map([["gone", "edge:1"]]), sendOnLink: () => sent.push(t) });
    const live = { session: { farewell: () => [{ t: "group-commit" }], wasRemoved: () => true }, hub: true, farewells: new Map(), farewellQuiet: new Map(), farewellSaid: new Map() };
    c.time = T0;
    c.sayFarewell("g", live, "gone", {});
    for (t = 1; t <= 25; t++) {
      c.time = T0 - back + t * 1_000;
      c.endFarewells(live, c.time);
      c.sayFarewell("g", live, "gone", {});
    }
    expect(sent).toEqual(back ? [0, 1, 11, 21] : [0, 10, 20]);
    expect(live.farewellSaid.size).toBe(1);
  });
});
