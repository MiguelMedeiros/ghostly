import { describe, expect, it } from "vitest";
import { beaconKeys } from "@ghostly/core";
import { CommunityWorld } from "./communityWorld";
// covers: groups.protocol.community-topology

const ended = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), ms))]);

/**
 * One community's beacon read that waits on the network (the relays' budget sends it to the DHT: 2.5 s each, and with
 * 200 communities on one device their reads and writes took minutes a tick) does not hold the others' turns: a knock on
 * another community of the same app is answered meanwhile, and the tick ends, so the app's other group timers go on.
 */
describe("a community whose beacon read waits on the network", { timeout: 60_000 }, () => {
  it("holds neither the tick nor another community's door, and gets no other turn until it ends", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const stuck = await alice.groups.create("Stuck");
    const id = await alice.groups.create("Open door");
    const link = await alice.groups.enableLink(id);
    await world.run(60_000);
    const beacon = beaconKeys(alice.groups.communities.session(stuck)!.state.rv, stuck).identity.pubKeyZ32;
    const resolve = alice.host.resolve.bind(alice.host);
    let asked = 0, release = () => {};
    const held = new Promise<void>(r => { release = r; });
    alice.host.resolve = (key, ...rest) => key === beacon ? (asked++, held.then(() => resolve(key, ...rest))) : resolve(key, ...rest);
    // The stuck community's beacon is read again within its half minute.
    let ticked = true;
    for (let t = 0; t < 40 && !asked; t++) { world.now += 1000; ticked = await ended(alice.groups.tick(world.now), 15_000); }
    expect(asked).toBe(1);
    // The tick that asked it ended: `Groups.tick`'s other timers go on.
    expect(ticked).toBe(true);
    await bob.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    let answered = false;
    for (let t = 0; t < 20 && !answered; t++) {
      world.now += 1000;
      await bob.groups.tick(world.now);
      expect(await ended(alice.groups.tick(world.now), 15_000)).toBe(true);
      answered = alice.host.entries(id).size > 0;
    }
    // Bob's knock was answered while the stuck read still waits, and that community got no second turn meanwhile.
    expect(answered).toBe(true);
    expect(asked).toBe(1);
    release();
    await world.until(() => world.member(bob, id), 60_000);
  });
});
