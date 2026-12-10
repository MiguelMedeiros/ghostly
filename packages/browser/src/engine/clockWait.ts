/**
 * What is left, at `now`, of a wait of `ms` that began at `at` (a `Date.now()` this side stored): 0 once it is over. A
 * start later than now was stored before the device clock went back (an NTP step, a clock that ran ahead set right):
 * that wait is over, as `RateWindow` counts it, or it would last the whole step on top of `ms`. A clock set forward
 * only ends a wait early.
 */
export function waitLeft(at: number, ms: number, now: number): number {
  return at > now ? 0 : Math.max(0, at + ms - now);
}
