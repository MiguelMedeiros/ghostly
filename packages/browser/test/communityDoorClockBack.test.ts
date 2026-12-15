import { describe, expect, it } from "vitest";
import { decodeCommunityLink, knockIdentity } from "@ghostly/core";
import { COMMUNITY_TIMINGS } from "../src/engine/community";
import { CommunityWorld, RELAY_NETWORK } from "./communityWorld";
// covers: groups.community.join

/**
 * The door's pace of knock reads (`knockRecordsToRead`) counts from its last read, and its warm, crowd and busy-lobby
 * windows end at a time, all on the device's wall clock. Set back (an NTP step, a wrong date put right), that last read
 * was "in the future": the door read no knock for as long as the clock went back, and nobody got in by the link meanwhile.
 * And a window ended that far ahead too: the door read the bell at its warm pace, as its own priority reads, and no other
 * knock record, for as long as the clock went back.
 */
describe("a community's door after its device clock is set back", { timeout: 120_000 }, () => {
  it.each([0, 10 * 60_000, 60 * 60_000])("set back %i ms: back at its usual pace within one warm window, and a joiner by the link is let in within seconds", async back => {
    const world = new CommunityWorld(undefined, RELAY_NETWORK);
    const alice = world.add("alice");
    // Alice's clock runs ahead until it is put right (a joiner's knock dated ahead of the door's clock is nobody).
    alice.clock = back;
    const id = await alice.groups.create("Door");
    const link = await alice.groups.enableLink(id);
    const entry = decodeCommunityLink(link)!;
    const record = (n: number) => knockIdentity({ g: `${entry.g}.${n}`, host: entry.host }).pubKeyZ32;
    const bell = record(0), others = new Set([1, 2, 3].map(record));
    // The link was shown 3 minutes ago: its warm window is over.
    await world.run(3 * 60_000);
    alice.clock = 0;
    await world.run(COMMUNITY_TIMINGS.knockWarmMs, 500);
    let reads = 0, priority = 0, other = 0;
    world.onPkarr = (p, op, key, _background, door) => {
      if (p !== alice || op !== "resolve") return;
      if (key === bell) { reads++; if (door) priority++; }
      if (others.has(key)) other++;
    };
    await world.run(COMMUNITY_TIMINGS.knockShardPollMs, 500);
    world.onPkarr = null;
    const perMinute = COMMUNITY_TIMINGS.knockShardPollMs / COMMUNITY_TIMINGS.knockPollMs;
    expect(reads).toBeGreaterThanOrEqual(perMinute - 2);
    expect(reads).toBeLessThanOrEqual(perMinute + 2);
    expect(priority).toBe(0);
    expect(other).toBeGreaterThanOrEqual(1);
    const bob = world.add("bob");
    await bob.groups.joinByLink(link);
    const took = await world.until(() => world.member(bob, id), 5 * 60_000, 500);
    expect(took).toBeLessThanOrEqual(30_000);
  });
});
