// covers: calls.audio, calls.decline
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";
import { NO_ANSWER_SHOWN_MS, RING_MS } from "../src/useWebRTC";

let devices: FakeMediaDevices;
let uninstall: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
  ({ devices, uninstall } = installWebRTCFakes());
});

afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

/** Our audio call rings out (RING_MS): "No answer" shows. */
async function rangOut(call: ReturnType<typeof renderCall>) {
  act(() => { void call.result.current.startCall(false); });
  devices.userMedia[0].grant();
  await settle();
  act(() => { vi.advanceTimersByTime(RING_MS); });
  expect(call.result.current.callState).toBe("idle");
  expect(call.result.current.noAnswer).toBe(true);
}

/**
 * "No answer" is about our call that rang out, for NO_ANSWER_SHOWN_MS. The contact calling back within that time showed
 * it over their ringing call, and the chat took that call's end for one its notice already said: a missed or declined
 * call back went unsaid, and the lock screen said "No answer" for it.
 */
describe("No answer, when a call comes or starts while it shows", () => {
  it("goes when the contact's call rings in, and does not come back when that call ends", async () => {
    const call = renderCall();
    await rangOut(call);

    act(() => { vi.advanceTimersByTime(2000); });
    call.receive(remote.offer(Date.now()));
    await settle();
    expect(call.result.current.callState).toBe("incoming");
    expect(call.result.current.noAnswer).toBe(false);

    // Their call stops ringing inside what was left of the 6 s: nothing says "No answer" again, then or later.
    call.receive(remote.hangUp(Date.now() + 1));
    await settle();
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(false);
    act(() => { vi.advanceTimersByTime(NO_ANSWER_SHOWN_MS); });
    expect(call.result.current.noAnswer).toBe(false);
  });

  it("stays gone while the contact's call is answered, past its own time", async () => {
    const call = renderCall();
    await rangOut(call);

    act(() => { vi.advanceTimersByTime(1000); });
    call.receive(remote.offer(Date.now()));
    await settle();
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[1].grant();
    await settle();
    expect(call.result.current.callState).toBe("connecting");
    expect(call.result.current.noAnswer).toBe(false);

    act(() => FakePeerConnection.instances[FakePeerConnection.instances.length - 1].setIceState("connected"));
    act(() => { vi.advanceTimersByTime(NO_ANSWER_SHOWN_MS); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.noAnswer).toBe(false);
  });

  it("still shows its whole time when no call comes", async () => {
    const call = renderCall();
    await rangOut(call);
    act(() => { vi.advanceTimersByTime(NO_ANSWER_SHOWN_MS - 1); });
    expect(call.result.current.noAnswer).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(call.result.current.noAnswer).toBe(false);
  });
});
