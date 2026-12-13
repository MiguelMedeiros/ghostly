import { REPLY_ID } from "./replies";
import { nextReactionNumber, validReactionNumber } from "./reactions";

/**
 * A pinned message (WISP 400 § Pinned message): one per chat, shown in a bar at the top. Whoever pins says which
 * message (the id both sides know it by, as a reply names it) and a number: the clock in milliseconds, past the pin
 * it replaces. An empty id unpins. The highest number wins, whatever order the frames arrive in, so the last pin wins
 * on every side and a late frame changes nothing. A number further ahead of the receiver's clock than
 * `PIN_CLOCK_SKEW_MS` is refused: clocks drift, but a number past that is the sender's choice, and one near the
 * largest safe integer would leave nobody a higher number to pin or unpin with.
 *
 * A 1:1 chat says it on the live session once both sides list `pin/1` in `paired-capabilities`, and the contact
 * confirms the number it took:
 *
 *     {"t":"paired-pin","id":"<message id>","n":1790000000000}
 *     {"t":"paired-pinned","n":1790000000000}
 *
 * A private group signs it and passes it over the edges (`group-pin`); a community seals it to the group as an
 * application frame (`pin`). Older apps drop all of these: a `t` they do not know.
 */

export const PIN_FRAME = "paired-pin";
export const PINNED_FRAME = "paired-pinned";
/** A pin in a private group, signed by the member who pinned, passed on by every member that takes it. */
export const GROUP_PIN_FRAME = "group-pin";
/** A pin in a community, as an application frame sealed to the group. */
export const COMMUNITY_PIN_FRAME = "pin";

/**
 * How far ahead of this device's clock a pin's number may be. What a session and a call allow a contact's clock
 * (`RTC_SIGNAL_FUTURE_MS`, `CALL_SIGNAL_FUTURE_MS`): a contact whose clock runs seven minutes ahead pairs, chats and
 * calls, and its pins were dropped, each said again every 30 seconds and never taken.
 */
export const PIN_CLOCK_SKEW_MS = 10 * 60_000;

export const PIN_LIMITS = {
  /**
   * Pin frames a receiver takes per window on one chat. In a 1:1 chat the rest are dropped unconfirmed and come again
   * (`resendMs`); a private group has no confirmation, so of the rest the receiver keeps the newest per edge and reads
   * it once the window has room.
   */
  receive: 10,
  windowMs: 10_000,
  /** A pin said on the live session and not confirmed is said again after this long. */
  resendMs: 30_000,
} as const;

/** A pin as it goes on the wire: the message's id ("" unpins) and the pinner's number. */
export interface WirePin { id: string; n: number }

/**
 * Who may pin in a group. The one place the rule lives (WISP 400 § Pinned message): in a private group any member,
 * in a community only its admin.
 */
export function mayPin(kind: "mesh" | "community", member: string, admin: string | undefined): boolean {
  return kind === "mesh" || member === admin;
}

/**
 * Whether a pin's number holds at `now`: a positive safe integer no further ahead of the clock than
 * `PIN_CLOCK_SKEW_MS`. A kept pin whose number does not hold (taken before receivers checked it) counts as none.
 */
export function pinNumberHolds(n: unknown, now = Date.now()): n is number {
  return validReactionNumber(n) && n <= now + PIN_CLOCK_SKEW_MS;
}

/**
 * The number for a new pin: the clock, or one past the pin shown now, whichever is higher. Past a shown pin whose
 * number does not hold, the clock: a receiver would refuse one past it.
 */
export function nextPinNumber(current = 0, now = Date.now()): number {
  if (current && !pinNumberHolds(current, now)) return Math.max(1, Math.floor(now));
  return Math.min(nextReactionNumber(current, now), Number.MAX_SAFE_INTEGER);
}

/**
 * Whether `pin` replaces the chat's pin now: a higher number wins; two pins with the same number (two sides at the
 * same millisecond) are settled by the id, so every side ends on the same one. A shown pin whose number does not hold
 * is replaced by any pin.
 */
export function pinIsNewer(current: WirePin | undefined, pin: WirePin, now = Date.now()): boolean {
  return !current || !pinNumberHolds(current.n, now) || pin.n > current.n || (pin.n === current.n && pin.id > current.id);
}

/**
 * A pin as a receiver takes it at `now`, or null: an id of a chat's shape or "" (unpinned), and a number that holds
 * (`pinNumberHolds`). One refused is not confirmed: its sender says it again, and it is taken once the clocks agree.
 */
export function readPin(raw: unknown, now = Date.now()): WirePin | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { id, n } = raw as Record<string, unknown>;
  if (typeof id !== "string" || (id !== "" && !REPLY_ID.test(id)) || !pinNumberHolds(n, now)) return null;
  return { id, n };
}

export function pinFrame(pin: WirePin): string {
  return JSON.stringify({ t: PIN_FRAME, id: pin.id, n: pin.n });
}

export function pinnedFrame(n: number): string {
  return JSON.stringify({ t: PINNED_FRAME, n });
}

/** The pin a `paired-pin` frame says, or null when it is malformed. */
export function parsePinFrame(frame: Record<string, unknown>): WirePin | null {
  return frame?.t === PIN_FRAME ? readPin(frame) : null;
}

/** The number a `paired-pinned` frame confirms, or null when it is malformed. */
export function parsePinnedFrame(frame: Record<string, unknown>): number | null {
  return frame?.t === PINNED_FRAME && validReactionNumber(frame.n) ? frame.n : null;
}
