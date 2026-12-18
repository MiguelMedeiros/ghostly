// covers: groups.community.leave, groups.link.join
import { describe, expect, it } from "vitest";
import { Communities } from "../src/engine/community";

/**
 * A community I left follows its chain a while, counted from when I left (`leftMoved`): ten minutes in all, a minute
 * when its link is opened again, fast asks of where the chain stands after ten seconds. Set back after the leave (an
 * automatic time correction, a wrong date put right), the device clock dates that leave after now: it counts from now
 * for every one of those windows alike, never as "just left" for one and "long ago" for another. All on the engine's
 * own clock (`leftMoved(groupId, now)`), never real time.
 */
const HOUR = 60 * 60_000;
const TICK = 5_000;
/** The clock goes back between the first tick after the leave and the next one. */
const STEP_AT = 5_000;
const T0 = Date.UTC(2026, 11, 16, 12);

interface Inner {
  leftBehind: Map<string, object>;
  stored: Map<string, object>;
  leftMoved(groupId: string, now: number): Promise<void>;
}

/**
 * A member (not the admin) whose leave no commit took yet, so it stays in its own roster and follows on. Ticks every
 * 5 s of real time for up to `span`; the clock is set back `back` right after `STEP_AT`. Real ms of each catch-up ask,
 * when the following stopped, and the leave times saved.
 */
async function follow(back: number, rejoin = false, span = 20 * 60_000) {
  const asked: number[] = [], saved: number[] = [];
  let t = 0, dropped: number | undefined;
  const host = { edges: () => new Map([["adm", "l-adm"], ["peer", "l-peer"]]), entries: () => new Map(), linkReady: () => true, sendOnLink: () => {}, closeEdge: async () => {} };
  const store = { putGroupLeft: async (row: { since: number }) => { saved.push(row.since); }, deleteGroupLeft: async () => {} };
  const c = new Communities(host as never, store as never) as unknown as Inner;
  const session = { myKey: "me", admin: "adm", roster: [["me"], ["adm"], ["peer"]], leftWaitsForSecret: false, state: { secrets: {} }, catchUp: () => { asked.push(t); } };
  c.leftBehind.set("g", { session, frame: { t: "group-leave" }, since: T0, heard: new Set(), saidAt: T0 });
  // Opened again through the link: the knock waits for the left session (`joinByLink`).
  if (rejoin) c.stored.set("g", { joining: { linkId: "entry:1" } });
  for (t = TICK; t <= span && dropped === undefined; t += TICK) {
    await c.leftMoved("g", T0 + t - (t > STEP_AT ? back : 0));
    if (!c.leftBehind.has("g")) dropped = t;
  }
  return { dropped, asked, saved };
}

describe("a community I left, after the device clock is set back", () => {
  it.each([HOUR, 60_000])("set back %i ms: it stops following ten minutes after the step, not the step later", async back => {
    const before = await follow(0), after = await follow(back);
    expect(before.dropped).toBe(605_000);
    // Ten minutes from the first tick after the step (10 s in), as if I had left then.
    expect(after.dropped).toBe(615_000);
    // Asking where the chain stands every 5 s over those ten minutes, about as often as with no step.
    expect(after.asked.length).toBeLessThanOrEqual(before.asked.length + 4);
  });

  it.each([HOUR, 60_000])("set back %i ms: its link opened again, the left session still waits its minute for a role on its way", async back => {
    const before = await follow(0, true, 5 * 60_000), after = await follow(back, true, 5 * 60_000);
    expect(before.dropped).toBe(60_000);
    // A minute from the first tick after the step, never at once.
    expect(after.dropped).toBe(70_000);
  });

  it("set back an hour: the leave is kept dated at the step, so the app started again counts from there too", async () => {
    const before = await follow(0, false, 60_000), after = await follow(HOUR, false, 60_000);
    expect(before.saved).toEqual([]);
    expect(after.saved).toEqual([T0 + 2 * TICK - HOUR]);
  });
});
