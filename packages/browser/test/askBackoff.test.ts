import { describe, expect, it } from "vitest";
import { AskBackoff } from "../src/engine/askBackoff";
// covers: wallet.cashu.pay-invoice, wallet.lightning.sources

/*
 * A wallet's growing wait between asks (a pending melt or swap, restored ecash, a Lightning card's payment). The time
 * of the next ask is kept as a clock reading: a device clock set back (NTP correcting a clock that ran ahead, a manual
 * change) moved it away by the whole step, and a pending payment was not asked about again for that long.
 */
describe("AskBackoff", () => {
  const t = 1_800_000_000_000;
  const DAY = 24 * 60 * 60_000;

  it("waits twice as long after each miss, up to its cap, and asks at once once forgotten", () => {
    const backoff = new AskBackoff(15_000, 60_000);
    expect(backoff.due("melt", t)).toBe(true);
    expect(backoff.missed("melt", t)).toBe(15_000);
    expect(backoff.due("melt", t + 14_999)).toBe(false);
    expect(backoff.at("melt", t)).toBe(t + 15_000);
    expect(backoff.missed("melt", t + 15_000)).toBe(30_000);
    expect(backoff.missed("melt", t + 45_000)).toBe(60_000);
    expect(backoff.missed("melt", t + 105_000)).toBe(60_000);
    backoff.forget("melt");
    expect(backoff.due("melt", t + 105_000)).toBe(true);
  });

  it("a clock set back does not hold a key for the step: it is asked, and waits its own wait from there", () => {
    const backoff = new AskBackoff(15_000, 5 * 60_000);
    backoff.missed("melt", t, true);
    backoff.missed("swap", t);
    const stepped = t - DAY;
    // Further off than any wait it was given: the clock went back. Due now, and a poll's timer (armed after it looks)
    // is armed for now, the wallet's `at(key, 0)` included.
    expect(backoff.due("melt", stepped)).toBe(true);
    expect(backoff.at("melt", 0)).toBe(stepped);
    // Asked with no answer: the wait counts from the clock as it is now.
    expect(backoff.missed("melt", stepped)).toBe(30_000);
    expect(backoff.due("melt", stepped + 29_999)).toBe(false);
    expect(backoff.due("melt", stepped + 30_000)).toBe(true);
    // A small step back still within the wait (10 s into it, 3 s back) keeps it: jitter is no way to ask sooner.
    expect(backoff.due("swap", t + 7000)).toBe(false);
    expect(backoff.at("swap", t + 7000)).toBe(t + 15_000);
  });
});
