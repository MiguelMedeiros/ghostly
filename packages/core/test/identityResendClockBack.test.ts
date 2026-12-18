// covers: proofs.share
import { afterEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createIdentity } from "../src/identity";
import {
  emptyIdentityLedger, identityStatement, IdentityExchange, newIdentityBinding,
  type IdentityLedger, type LocalIdentityProof,
} from "../src/identityProofs";

/**
 * A share whose request never reaches the contact (the channel stays up) is asked for again after 1, 2, 4 and 8 min.
 * The device clock is stepped right after the first request: only `Date` moves, the timers keep real time.
 */
async function requestsAfterStep(stepMs: number) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(1_800_000_000_000);
  const externalSeed = ed25519.utils.randomSecretKey();
  const subject = Array.from(ed25519.getPublicKey(externalSeed), b => b.toString(16).padStart(2, "0")).join("");
  const { binding, seed } = newIdentityBinding({ provider: "test", subject, validitySeconds: 30 * 86_400, now: 1_800_000_000 });
  const statement = identityStatement(binding);
  const proof: LocalIdentityProof = { statement, evidence: { sig: Array.from(ed25519.sign(statement.bytes, externalSeed)) }, seed };
  let ledger: IdentityLedger = emptyIdentityLedger();
  const frames: { t?: string }[] = [];
  const scope = { subject: createIdentity().pubKeyZ32, audience: createIdentity().pubKeyZ32, context: "a".repeat(64), session: "s".repeat(64) };
  const exchange = new IdentityExchange({
    scope: () => scope,
    send: frame => { frames.push(frame as { t?: string }); },
    storage: { read: () => ledger, update: async change => { ledger = change(structuredClone(ledger)); } },
    providers: () => ["test"], localProof: id => id === statement.id ? proof : undefined,
    verify: async () => { throw new Error("not used"); },
  });
  await exchange.share(statement.id, true);
  const requests = () => frames.filter(f => f.t === "idp-request").length;
  const first = requests();
  vi.setSystemTime(Date.now() + stepMs);
  const counts: Record<string, number> = {};
  let prev = 0;
  for (const min of [1.1, 2.1, 5, 15, 60]) {
    await vi.advanceTimersByTimeAsync((min - prev) * 60_000);
    prev = min;
    counts[`${min} min`] = requests();
  }
  exchange.stop();
  return { first, counts };
}

afterEach(() => { vi.useRealTimers(); });

describe("an unanswered proof request after the device clock is stepped", () => {
  const onTime = { "1.1 min": 2, "2.1 min": 2, "5 min": 3, "15 min": 4, "60 min": 5 };
  for (const [label, step] of [["no step", 0], ["a day back", -86_400_000], ["an hour back", -3_600_000], ["an hour forward", 3_600_000]] as const)
    it(`is sent again on time with ${label}`, async () => {
      const { first, counts } = await requestsAfterStep(step);
      expect(first).toBe(1);
      expect(counts).toEqual(onTime);
    });
});
