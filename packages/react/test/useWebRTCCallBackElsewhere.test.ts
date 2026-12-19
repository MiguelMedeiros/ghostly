// covers: calls.decline, calls.ring-elsewhere
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWebRTCFakes, remote } from "./fakes";
import { renderCall } from "./harness";
import { RING_MS } from "../src/useWebRTC";

/**
 * A call declined here, and the contact ringing right back: this page clears its record 5 s after its decline, while
 * the call-back may still ring. The engine keeps that call (its `call-handled`), so another page that answers it later
 * stops it ringing here; before, this page rang on, wrote "Missed call" over a call that was on, and cleared its record.
 */
let uninstall: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
  ({ uninstall } = installWebRTCFakes());
});
afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

const lines = (call: ReturnType<typeof renderCall>) => call.addCallEventMessage.mock.calls.map(([type]) => type);

/** The contact's call declined here at 0 s, and their call back ringing from 1 s. */
function calledBack() {
  const call = renderCall();
  call.receive(remote.offer(Date.now()));
  act(() => call.result.current.rejectCall());
  act(() => { vi.advanceTimersByTime(1000); });
  call.receive(remote.offer(Date.now()));
  expect(call.result.current.callState).toBe("incoming");
  return call;
}

describe("a call-back ringing past this page's clear", () => {
  it("answered on another page at 8 s: stops ringing, no missed line, and nothing sent over that page's answer", () => {
    const call = calledBack();
    act(() => { vi.advanceTimersByTime(4000); });
    // The decline's clear went out while the call-back rang.
    expect(call.publishedKinds()).toEqual(["h", null]);
    expect(call.result.current.callState).toBe("incoming");

    act(() => { vi.advanceTimersByTime(3000); });
    call.handledElsewhere();

    expect(call.result.current.callState).toBe("idle");
    act(() => { vi.advanceTimersByTime(RING_MS * 2); });
    expect(lines(call)).not.toContain("call_missed");
    expect(call.publishedKinds()).toEqual(["h", null]);
  });

  it("nobody answers: it rings out here with a missed line and a cleared record", () => {
    const call = calledBack();
    act(() => { vi.advanceTimersByTime(RING_MS + 1000); });
    expect(call.result.current.callState).toBe("idle");
    expect(lines(call).filter((type) => type === "call_missed")).toHaveLength(1);
    expect(call.publishedKinds()).toEqual(["h", null, null]);
  });
});
