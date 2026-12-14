// covers: calls.reconnect
import { describe, expect, it } from "vitest";
import { CALL_SIGNAL_MAX_AGE_MS } from "../src/callSignal";
import { PAIRED_CALL_FRAME, PairedCalls } from "../src/pairedCalls";

describe("PairedCalls across session reconnects and clock steps", () => {
  it("a reconnect two minutes into a live call keeps the call on and its parting and depart hang-ups intact", () => {
    let now = 1_000_000;
    const caller = new PairedCalls(() => now);
    const callee = new PairedCalls(() => now);

    const offer = JSON.stringify({ t: "o", ts: now });
    caller.set(offer);
    callee.heard(offer);

    now += 1_000;
    const answer = JSON.stringify({ t: "a", ts: now, o: 1_000_000 });
    callee.set(answer);
    caller.heard(answer);

    // Two minutes into the call, the chat transport reconnects or upgrades and asks pending() + parting().
    now += CALL_SIGNAL_MAX_AGE_MS + 5_000;
    expect(caller.pending()).toBeNull();
    expect(callee.pending()).toBeNull();

    expect(caller.on).toBe(true);
    expect(callee.on).toBe(true);
    expect(caller.parting()).toEqual({ t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: 1_000_001 }) });
    expect(callee.parting()).toEqual({ t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: 1_001_001 }) });

    // Even when the caller sent a camera state change earlier in the call, pending() after 2 minutes keeps caller.on true.
    const picture = JSON.stringify({ t: "v", ts: now, v: 1, k: "c" });
    caller.set(picture);
    callee.heard(picture);
    now += CALL_SIGNAL_MAX_AGE_MS + 5_000;
    expect(caller.pending()).toBeNull();
    expect(caller.on).toBe(true);
    expect(callee.hangUp()).toEqual({ t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: now }) });
    expect(caller.hangUp()).toEqual({ t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: now }) });
  });

  it("does not emit another hang-up or parting frame after the contact already hung up", () => {
    let now = 2_000_000;
    const calls = new PairedCalls(() => now);
    calls.set(JSON.stringify({ t: "o", ts: now }));
    now += 500;
    calls.heard(JSON.stringify({ t: "a", ts: now }));
    now += 5_000;
    calls.heard(JSON.stringify({ t: "h", ts: now }));

    expect(calls.on).toBe(false);
    expect(calls.parting()).toBeNull();
    expect(calls.hangUp()).toBeNull();
  });

  it("orders a contact's incoming call after a local clear in the same millisecond or after a backward clock step", () => {
    let now = 5_000_000;
    const calls = new PairedCalls(() => now);
    calls.set(null);
    // Contact's offer arrives in the very same millisecond:
    expect(calls.heard(JSON.stringify({ t: "o", ts: 100 }))).toBe(true);
    expect(calls.on).toBe(true);
    expect(calls.hangUp({ declineRinging: true })).toEqual({ t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: now }) });

    // Device clock steps backward by an hour after a local clear, then a new call arrives:
    calls.set(null);
    now -= 60 * 60_000;
    expect(calls.heard(JSON.stringify({ t: "o", ts: 200 }))).toBe(true);
    expect(calls.on).toBe(true);
    expect(JSON.parse(calls.hangUp({ declineRinging: true })!.s)).toEqual({ t: "h", ts: now });

    // An unanswered outgoing offer does not stay on for an hour when the device clock steps backward:
    calls.set(JSON.stringify({ t: "o", ts: now }));
    now -= 60 * 60_000;
    expect(calls.on).toBe(true);
    now += CALL_SIGNAL_MAX_AGE_MS + 1;
    expect(calls.on).toBe(false);
    expect(calls.pending()).toBeNull();
  });
});
