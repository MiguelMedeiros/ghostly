import { chat, expect, say, test } from "../support/fixtures";
import { pair } from "../support/paired";

/**
 * A relay that answers, but slowly, must not slow a pairing down. Here every request to `pkarr.pubky.org` waits
 * `E2E_SLOW_RELAY_MS` (8 s by default) before the test's relay answers it; `pkarr.pubky.app` answers at once. A read
 * asks the next relay too once the first has not answered within the hedge delay (`HEDGE_MS` in
 * packages/core/src/relay.ts), takes the first good answer, and starts later reads with the faster relay: the two
 * people are live in about the time a pairing takes with both relays fast.
 *
 * `E2E_SLOW_RELAY_MS=0` measures the same pairing with both relays fast. Each run prints its time.
 */
const SLOW_MS = Number(process.env.E2E_SLOW_RELAY_MS ?? 8_000);
/**
 * Measured on 2026-10-03, four runs each: both relays fast, live in 4.0 to 4.2 s; one relay 8 s slow, 5.5 to 5.8 s with
 * hedged reads, 11.7 to 11.9 s when reads asked the next relay only once the first had answered. Again on 2026-10-05:
 * fast 3.9 to 4.3 s, slow 5.1 to 6.7 s.
 *
 * The bound is over the same pairing with both relays fast, made in the same test: a busy machine (the e2e loop on One,
 * two workers on four cores) slows both, and a fixed 9 s failed there with nothing wrong. A pairing that waits for the
 * slow relay costs about `SLOW_MS` more than that; hedged reads cost a second or two. Half of `SLOW_MS` lies between.
 *
 * The fast pairing is made before and after the slowed one and the bound is over the slower of the two: one quick
 * sample alone (5.6 s against 6.5 to 8.3 s in other runs of the e2e loop) put the bound under a slowed pairing of 10.1 s
 * that the load, not the slow relay, had slowed.
 */
const MARGIN_MS = Number(process.env.E2E_SLOW_RELAY_MARGIN_MS ?? SLOW_MS / 2);

test("a slow relay does not slow a pairing down: reads take the other relay's answer", {
  tag: ["@feature:core.relay-client"],
}, async ({ peer }) => {
  // Both relays fast: what a pairing takes on this machine, now.
  const pairFast = async (name: string) => {
    const [fastAlice, fastBob] = await Promise.all([peer(`${name}-alice`), peer(`${name}-bob`)]);
    const fastStarted = Date.now();
    await pair(fastAlice, fastBob);
    const fastMs = Date.now() - fastStarted;
    await Promise.all([fastAlice.context.close(), fastBob.context.close()]);
    return fastMs;
  };
  const fastBeforeMs = await pairFast("fast-before");

  const [alice, bob] = await Promise.all([peer("slow-alice"), peer("slow-bob")]);
  let slowed = 0;
  if (SLOW_MS > 0) for (const p of [alice, bob]) {
    // Registered after the fixture's relay, so it runs first: it waits, then hands the request to the test's relay.
    await p.context.route(/^https:\/\/pkarr\.pubky\.org\//, async (route) => {
      slowed++;
      await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
      await route.fallback().catch(() => { /* the page cancelled it (another relay answered first), or closed */ });
    });
  }
  const started = Date.now();
  await pair(alice, bob);
  const tookMs = Date.now() - started;
  expect(slowed).toBeGreaterThan(0);

  await say(alice, "past the slow relay");
  await expect(chat(bob).getByText("past the slow relay")).toBeVisible({ timeout: 20_000 });
  await Promise.all([alice.context.close(), bob.context.close()]);

  const fastAfterMs = await pairFast("fast-after");
  const fastMs = Math.max(fastBeforeMs, fastAfterMs);
  console.log(`[relay-slow] slow relay ${SLOW_MS} ms: paired in ${tookMs} ms (${slowed} requests to the slow relay); both fast: ${fastBeforeMs} ms before, ${fastAfterMs} ms after`);
  expect(tookMs).toBeLessThan(fastMs + MARGIN_MS);
});
