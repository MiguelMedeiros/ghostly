/**
 * How a wall-clock stamp (a `Date.now()` this side took earlier) is read once the device clock may have been stepped
 * since: an NTP step, a clock that ran ahead set right, a user who changed the time. A stamp dated after `now` was taken
 * before the clock went back. Which way that counts depends on what the stamp is for, so the rule is a choice of name:
 *
 * - `sinceRepeat`: a repeat or spacing stamp (last said, last read, last woken). After now = long ago, so the next
 *   repeat goes at once instead of waiting out the whole step.
 * - `waitLeft`: what is left of a wait that began at a stamp. After now = over, for the same reason.
 * - `sinceState`: when a state began (since when something holds). After now = it began now, never a negative age.
 *
 * Only a step back needs a rule: a clock set forward makes every wall-clock span look longer, so a wait ends early once
 * and nothing is held. In-memory spans that must not move with the clock at all use the monotonic clock instead.
 */

/** How long ago a repeat or spacing stamp `at` was taken, as of `now`. One dated after now counts as long ago. */
export function sinceRepeat(at: number, now: number): number {
  return at > now ? Infinity : now - at;
}

/**
 * What is left, at `now`, of a wait of `ms` that began at `at` (a `Date.now()` this side stored): 0 once it is over. A
 * start later than now was stored before the device clock went back: that wait is over, as `RateWindow` counts it, or
 * it would last the whole step on top of `ms`. A clock set forward only ends a wait early.
 */
export function waitLeft(at: number, ms: number, now: number): number {
  return at > now ? 0 : Math.max(0, at + ms - now);
}

/** How long a state that began at `since` has held, as of `now`. A start dated after now counts as now: 0, never less. */
export function sinceState(since: number, now: number): number {
  return Math.max(0, now - since);
}
