import { afterEach, describe, expect, it, vi } from "vitest";
import { Outbox, RESEND_POLICY } from "../src/engine/outbox";
import type { StoredMessage } from "../src/shared/types";
// covers: chat.paired.offline-send

const WIRE = "abcdefghijklmnopqrstuv", MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
afterEach(() => vi.useRealTimers());

/**
 * The first start of the profile on a device it moved to, whose clock runs `takerAhead` ahead of the old device's: the
 * row is as the old device's outbox wrote it, its times by the old clock. `known`: the move said how far apart the two
 * clocks were (`clockAhead`, the old device's clock ahead of this one's); not, as after a move from an older app.
 */
function moved(takerAhead: number, row: Partial<StoredMessage>, options: { known?: boolean; pendingUntil?: number } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const stored: StoredMessage = { linkId: "moved-clock", id: `me_${WIRE}`, wireId: WIRE, text: "hello", sender: "me", timestamp: Date.now(), via: "datalink", ...row };
  const store = {
    read: async () => [{ ...stored }],
    update: async (_id: string, delivery: NonNullable<StoredMessage["delivery"]>, error?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>) => {
      if (stored.delivery !== "delivered") Object.assign(stored, extra, { delivery, deliveryError: error });
    },
  };
  const box = new Outbox(store, async () => "You are offline.", 6 * HOUR, options.pendingUntil === undefined ? undefined : () => options.pendingUntil,
    { resender: { ready: () => false }, now: () => Date.now() + takerAhead, boot: null, ...(options.known !== false && { clockAhead: -takerAhead }) });
  return { row: stored, box };
}

/** A text queued for an away contact 10 minutes before the move, by the old device's clock. */
const queuedBefore = (): Partial<StoredMessage> => ({
  timestamp: Date.now() - 10 * MINUTE, delivery: "queued", deliveryError: "Not confirmed yet.", resendUntil: Date.now() - 10 * MINUTE + RESEND_POLICY.windowMs,
});

describe("after a move to a device whose clock is off the old one's", () => {
  it.each([["behind 2 days", -2 * DAY], ["the same", 0], ["ahead an hour", HOUR], ["ahead a day", DAY], ["ahead 6 days", 6 * DAY], ["ahead 8 days", 8 * DAY]])(
    "a text queued 10 minutes before keeps the rest of its week (%s)", async (_, takerAhead) => {
      const t = moved(takerAhead, queuedBefore());
      const stamped = t.row.resendUntil!;
      await t.box.recover();
      // Stored as this clock reads it: a later start reads it so too.
      expect(t.row.resendUntil).toBe(stamped + takerAhead);
      await vi.advanceTimersByTimeAsync(RESEND_POLICY.windowMs - 15 * MINUTE);
      expect(t.row).toMatchObject({ delivery: "queued", deliveryError: "Not confirmed yet." });
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(t.row.delivery).toBe("failed");
      await t.box.stop();
    });

  it("a text awaiting its DHT receipt keeps the rest of its wait (ahead 7 hours)", async () => {
    const t = moved(7 * HOUR, { via: "pkarr", delivery: "sent" }, { pendingUntil: Date.now() + 5 * HOUR + 50 * MINUTE });
    await t.box.recover();
    await vi.advanceTimersByTimeAsync(5 * HOUR + 45 * MINUTE);
    expect(t.row.delivery).toBe("sent");
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(t.row).toMatchObject({ delivery: "failed", deliveryError: expect.stringContaining("No DHT receipt before it expired.") });
    await t.box.stop();
  });

  it("a deadline the shift would put past a whole window from now is held to one", async () => {
    // Stamped 20 days ahead: the old device's clock had gone back since it queued the text.
    const t = moved(8 * DAY, { ...queuedBefore(), resendUntil: Date.now() + 20 * DAY });
    await t.box.recover();
    expect(t.row.resendUntil).toBe(Date.now() + 8 * DAY + RESEND_POLICY.windowMs);
    await t.box.stop();
  });

  it("with no clock from the old device (an older app), the deadline is read by this clock as before", async () => {
    const t = moved(8 * DAY, queuedBefore(), { known: false });
    await t.box.recover();
    expect(t.row).toMatchObject({ delivery: "failed", deliveryError: expect.stringContaining("Not confirmed within 7 days") });
    await t.box.stop();
  });
});
