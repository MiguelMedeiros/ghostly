// covers: calls.audio, calls.cancel

import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";
import { CONNECT_TIMEOUT_MS, RING_MS } from "../src/useWebRTC";

// The contact answers just as our ring runs out: the answer is taken when it arrives, while the connection is still
// being given it (`setRemoteDescription`), so RING_MS running out in between does not hang the answered call up as
// "No answer".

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

/** The call lines the chat was given, in order. */
const lines = (call: ReturnType<typeof renderCall>) => call.addCallEventMessage.mock.calls.map(([type]) => type);

/** Places an audio call and gets it to the offer, with the microphone granted. */
async function offered(call: ReturnType<typeof renderCall>) {
  act(() => { void call.result.current.startCall(false); });
  devices.userMedia[0].grant();
  await settle();
  return FakePeerConnection.instances[0];
}

/** Holds the connection's next `setRemoteDescription` until the test settles it. */
function holdRemoteDescription(pc: FakePeerConnection) {
  const held = deferred<void>();
  const real = pc.setRemoteDescription.bind(pc);
  pc.setRemoteDescription = async (description: RTCSessionDescriptionInit) => {
    await held.promise;
    await real(description);
  };
  return held;
}

describe("an answer that arrives as our ring runs out", () => {
  it("connects, and is not hung up as \"No answer\" while the connection takes it", async () => {
    const call = renderCall();
    const pc = await offered(call);

    act(() => { vi.advanceTimersByTime(RING_MS - 5); });
    expect(call.result.current.callState).toBe("offering");
    const held = holdRemoteDescription(pc);

    call.receive(remote.answer(Date.now()));
    act(() => { vi.advanceTimersByTime(10); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.result.current.noAnswer).toBe(false);

    held.resolve();
    await settle();

    expect(call.result.current.callState).toBe("connecting");
    expect(call.result.current.noAnswer).toBe(false);
    expect(lines(call)).toEqual(["call_started"]);
    expect(call.publishedKinds()).toEqual(["o"]);
    expect(pc.closed).toBe(false);
  });

  it("still ends, as a failed answer does, when the connection cannot take it", async () => {
    const call = renderCall();
    const pc = await offered(call);

    act(() => { vi.advanceTimersByTime(RING_MS - 5); });
    const held = holdRemoteDescription(pc);
    call.receive(remote.answer(Date.now()));
    act(() => { vi.advanceTimersByTime(10); });

    const failure = new DOMException("Bad answer", "InvalidAccessError");
    held.reject(failure);
    await settle();

    expect(call.result.current.callState).toBe("idle");
    expect(call.onError).toHaveBeenCalledWith(failure);
    expect(call.result.current.noAnswer).toBe(false);
    // As an answer this device cannot take ends at any time: the chat says the call failed, and the contact who
    // answered is told so (`r: "u"`).
    expect(lines(call)).toEqual(["call_started", "call_failed"]);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(JSON.parse(call.published[call.published.length - 1]!)).toMatchObject({ t: "h", r: "u" });
    expect(call.result.current.noPath).toBe(false);
    expect(pc.closed).toBe(true);
    expect(call.fastPoll()).toBe(false);
  });

  it("ends as could not connect when the connection never finishes taking it", async () => {
    const call = renderCall();
    const pc = await offered(call);

    act(() => { vi.advanceTimersByTime(RING_MS - 5); });
    holdRemoteDescription(pc);
    call.receive(remote.answer(Date.now()));
    act(() => { vi.advanceTimersByTime(10); });
    expect(call.result.current.callState).toBe("offering");

    act(() => { vi.advanceTimersByTime(CONNECT_TIMEOUT_MS); });
    await settle();

    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(false);
    expect(call.result.current.noPath).toBe(true);
    expect(lines(call)).toEqual(["call_started", "call_failed"]);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(pc.closed).toBe(true);
  });

  it("a call nobody answers still hangs up at RING_MS as \"No answer\"", async () => {
    const call = renderCall();
    const pc = await offered(call);

    act(() => { vi.advanceTimersByTime(RING_MS - 1); });
    expect(call.result.current.callState).toBe("offering");
    act(() => { vi.advanceTimersByTime(1); });

    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(true);
    expect(lines(call)).toEqual(["call_started", "call_unanswered"]);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(pc.closed).toBe(true);
  });

  it("a call whose answer was taken earlier and then hung up rings no more: the next call rings its own RING_MS", async () => {
    const call = renderCall();
    const pc = await offered(call);
    act(() => { vi.advanceTimersByTime(1000); });
    call.receive(remote.answer(Date.now()));
    await settle();
    expect(call.result.current.callState).toBe("connecting");
    act(() => call.result.current.hangUp());
    expect(pc.closed).toBe(true);

    act(() => { vi.advanceTimersByTime(10_000); });
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    expect(call.result.current.callState).toBe("offering");

    act(() => { vi.advanceTimersByTime(RING_MS); });
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(true);
    expect(lines(call)[lines(call).length - 1]).toBe("call_unanswered");
  });
});
