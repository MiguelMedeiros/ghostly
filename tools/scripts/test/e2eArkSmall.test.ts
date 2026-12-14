import type { Locator } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { smallExpiredArk } from "../../../e2e/support/arkRecover";

// covers: wallet.ark.recover
/*
 * `smallExpiredArk` (e2e/support/arkRecover.ts) reads the Ark wallet's "too few to recover" row between recovery
 * turns. In the web e2e round the wallet's 10 s poll saw Bob's other coins expire right after the row was seen: the
 * row went and the Recover one came, and the read waited 30 s for a row that never came back, failing the test
 * instead of letting the next turn press Recover. Here the panel is a fake whose row is seen, then gone when read.
 */

/** A panel whose `ark-small` row answers `isVisible` with `visible`, then reads `text` (null: the row has gone). */
function panel(visible: boolean, text: string | null): { panel: Locator; timeouts: (number | undefined)[] } {
  const timeouts: (number | undefined)[] = [];
  const row = {
    isVisible: async () => visible,
    innerText: async (options?: { timeout?: number }) => {
      timeouts.push(options?.timeout);
      if (text !== null) return text;
      // Playwright's own wait for a missing element: the full timeout given, 30 s in the e2e config.
      const timeout = options?.timeout ?? 30_000;
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeout, 3_000)));
      throw new Error(`locator.innerText: Timeout ${timeout}ms exceeded.`);
    },
  };
  return { panel: { getByTestId: (id: string) => (id === "ark-small" ? row : null) } as unknown as Locator, timeouts };
}

describe("smallExpiredArk", () => {
  it("reads the sats of the row", async () => {
    expect(await smallExpiredArk(panel(true, "100 test sats expired, too few to recover on their own").panel)).toBe(100);
    expect(await smallExpiredArk(panel(true, "1,250 test sats expired").panel)).toBe(1250);
  });

  it("is 0 when the row is not there", async () => {
    expect(await smallExpiredArk(panel(false, null).panel)).toBe(0);
  });

  it("is 0 at once when the row goes between being seen and being read (the Recover row came instead)", async () => {
    const fake = panel(true, null);
    const started = Date.now();
    expect(await smallExpiredArk(fake.panel)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.timeouts.every((timeout) => timeout !== undefined && timeout <= 1_000)).toBe(true);
  });
});
