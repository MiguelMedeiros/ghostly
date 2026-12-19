import { afterEach, describe, expect, it } from "vitest";
import { decodeCommunityLink, knockIdentity, knockRecords } from "@ghostly/core";
import { COMMUNITY_TIMINGS } from "../src/engine/community";
import { setJoinTraceSink } from "../src/engine/joinTrace";
import { CommunityWorld } from "./communityWorld";
// covers: groups.community.join

/**
 * The door reads its knock bell; the relays' budget may hold that read back, and the relay client then answers the
 * bell as the door last read it, with only `readHeldBackFor` to say so. The join trace said `knock.read ... knocks 0`
 * for such a read, as for a bell nobody knocked on, which points away from the budget (a door's bell held back 3 to 6
 * times in a row while a joiner waited 18 to 23 s, 4 apps on loopback relays). It says `held` now, beside `failed`.
 */
afterEach(() => setJoinTraceSink(null));

type Line = { step: string; records?: number; knocks?: number; held?: number; failed?: number };

describe("a door whose bell read the relays held back", { timeout: 120_000 }, () => {
  it("says so in the join trace, and sees the knock at its next read once the hold ends", async () => {
    const world = new CommunityWorld();
    world.heldReads = true;
    const admin = world.add("admin");
    const id = await admin.groups.create("Bell");
    const link = await admin.groups.enableLink(id), entry = decodeCommunityLink(link)!;
    const record = { g: `${entry.g}.0`, host: entry.host }, bell = knockIdentity(record).pubKeyZ32;
    // The door has read its bell once (someone knocked there long ago): it knows the record.
    world.pkarr.set(bell, knockRecords(record, []));
    await world.run(20_000);
    const lines: Line[] = [];
    setJoinTraceSink(line => lines.push(JSON.parse(line)));
    const doorReads = () => lines.filter(l => l.step === "knock.read" && l.records !== undefined);
    // From now on the budget holds the door's bell reads back.
    world.holdRead = (peer, key) => peer === admin && key === bell;
    const joiner = world.add("joiner");
    await joiner.groups.joinByLink(link);
    await world.run(20_000);
    const reads = doorReads();
    expect(reads.length).toBeGreaterThan(0);
    // Each read answered the bell from before the knock, and the trace says it was held, not that nobody knocked.
    expect(reads.every(l => (l.held ?? 0) >= 1 && l.knocks === 0), JSON.stringify(reads)).toBe(true);
    expect(lines.some(l => l.step === "knock.seen")).toBe(false);
    expect(world.member(joiner, id)).toBe(false);
    // Once the hold ends, the door's next bell read (one poll at most, and a step) sees the knock and lets the joiner in.
    world.holdRead = null;
    const seenIn = await world.until(() => lines.some(l => l.step === "knock.seen"), 60_000);
    expect(seenIn).toBeLessThanOrEqual(COMMUNITY_TIMINGS.knockPollMs + 1_000);
    const after = doorReads().at(-1)!;
    expect(after.held).toBeUndefined();
    expect(after.knocks).toBeGreaterThan(0);
    await world.until(() => world.member(joiner, id), 60_000);
  });
});
