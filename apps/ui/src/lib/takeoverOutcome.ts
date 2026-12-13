import type { Translate } from "../contexts/I18nContext";
import type { Problem } from "./problemText";

/** What `deviceTakeover` answers (packages/browser `devices/links.ts`): the turn's outcome, never a packet or a key. */
export interface TakeoverOutcome {
  kind: string;
  /** A standby's screen (`show`): `cannot-check` when the turn read got no good answer. */
  screen?: string;
  /** The turn read's result (`unreachable`, `closed`, `tombstone`, …). */
  result?: string;
  /** The device's state after it (`gated`). */
  state?: string;
  /** Nothing can be written above what this device saw at the address. */
  exhausted?: true;
}

/** The line a Take over ends on when this device is not the active one after it, and whether pressing it again may help. */
export interface TakeoverLine { problem: Problem; tryAgain: boolean }

/**
 * What a forced takeover (or a device set of its own) that did not start says (WISP 06 § Forced takeover). Null for
 * `start`. Only a device that wrote its turn and went back to what it was (`gated` as `standby` or `superseded`) lost a
 * race; a read with no good answer (`show` `cannot-check`, a replaced device's `stay`) wrote nothing, and is said as
 * such, with Try again; a closed address (`closed`, `exhausted`) or a tombstone that keeps it waiting (`moving`) is
 * "Something else closed your device set"; a tombstone that removed it says so.
 */
export function takeoverOutcomeLine(outcome: TakeoverOutcome, t: Translate): TakeoverLine | null {
  const line = (title: string, next?: string, tryAgain = false): TakeoverLine => ({ problem: { tone: "error", title, ...(next ? { next } : {}) }, tryAgain });
  if (outcome.kind === "start") return null;
  if (outcome.exhausted || outcome.result === "closed") return line(t("devices.takeover.closed"));
  switch (outcome.kind) {
    // A wait is never red: the network is not there yet, and nothing was refused.
    case "wait": return { problem: { tone: "wait", title: t("devices.takeover.ownSetWait") }, tryAgain: false };
    // A device set of its own (`ownSet.ts`): another device of the old set started over first, or the remover's tombstone stands.
    case "removed": return line(t("devices.takeover.ownSetRemoved"));
    case "lost": return line(t("devices.takeover.lostRace"));
    case "gated":
      if (outcome.state === "removed") return line(t("devices.standby.title.removed"), t("devices.standby.hint.removed"));
      if (outcome.state === "moving") return line(t("devices.takeover.closed"));
      return line(t("devices.takeover.lostRace"));
    // Anything else wrote nothing: the turn could not be read well enough to take it.
    default: return line(t("devices.limited.title"), t("devices.limited.hint"), true);
  }
}
