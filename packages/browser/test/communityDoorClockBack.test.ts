import { describe, expect, it } from "vitest";
import { decodeCommunityLink, knockIdentity } from "@ghostly/core";
import { COMMUNITY_TIMINGS } from "../src/engine/community";
import { CommunityWorld, RELAY_NETWORK } from "./communityWorld";
// covers: groups.community.join

/**
 * The door's pace of knock reads (`knockRecordsToRead`) counts from its last read, on the device's wall clock. Set back
 * (an NTP step, a wrong date put right), that last read was "in the future": the door read no knock for as long as the
 * clock went back, and nobody got in by the link meanwhile.
 */
describe("a community's door after its device clock is set back", { timeout: 120_000 }, () => {
  it.each([0, 60 * 60_000])("set back %i ms: still reads the bell at its pace, and a joiner by the link is let in within seconds", async back => {
    const world = new CommunityWorld(undefined, RELAY_NETWORK);
    const alice = world.add("alice");
    const id = await alice.groups.create("Door");
    const link = await alice.groups.enableLink(id);
    const entry = decodeCommunityLink(link)!;
    const bell = knockIdentity({ g: `${entry.g}.0`, host: entry.host }).pubKeyZ32;
    await world.run(3 * 60_000);
    alice.clock = (alice.clock ?? 0) - back;
    let reads = 0;
    world.onPkarr = (p, op, key) => { if (p === alice && op === "resolve" && key === bell) reads++; };
    await world.run(60_000, 500);
    world.onPkarr = null;
    expect(reads).toBeGreaterThanOrEqual(60_000 / COMMUNITY_TIMINGS.knockPollMs - 2);
    const bob = world.add("bob");
    await bob.groups.joinByLink(link);
    const took = await world.until(() => world.member(bob, id), 5 * 60_000, 500);
    expect(took).toBeLessThanOrEqual(30_000);
  });
});
