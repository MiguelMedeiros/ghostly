// covers: calls.audio, calls.no-path
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";
import { CONNECT_TIMEOUT_MS } from "../src/useWebRTC";

// The contact answered our call and their app died before the call connected; they call again (WISP 601, "On a call
// already"). Their newer offer is their call now: ours ends with its line and sends nothing, and theirs rings, as it
// does once the call connected. Waiting out our connect timeout instead would end their new call there as failed.

let devices: FakeMediaDevices;
let uninstall: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  ({ devices, uninstall } = installWebRTCFakes());
});

afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

const lines = (call: ReturnType<typeof renderCall>) => call.addCallEventMessage.mock.calls.map(([type]) => type);

/** Our call, answered by the contact: connecting, ICE not up yet. Returns its connection and the answer's `ts`. */
async function connecting(call: ReturnType<typeof renderCall>) {
  act(() => { void call.result.current.startCall(false); });
  devices.userMedia[devices.userMedia.length - 1].grant();
  await settle();
  const answeredAt = Date.now() + 1;
  call.receive(remote.answer(answeredAt));
  await settle();
  expect(call.result.current.callState).toBe("connecting");
  return { pc: FakePeerConnection.instances[FakePeerConnection.instances.length - 1], answeredAt };
}

describe("a newer offer from the contact while the call they answered still connects", () => {
  it("is them starting over: ours ends with no hang-up, theirs rings, and nothing fails at the connect timeout", async () => {
    const call = renderCall();
    const { pc } = await connecting(call);

    act(() => { vi.advanceTimersByTime(1000); });
    const again = Date.now();
    call.receive(remote.offer(again));
    await settle();

    expect(call.result.current.callState).toBe("incoming");
    expect(call.result.current.ringingOffer?.ts).toBe(again);
    expect(pc.close).toHaveBeenCalledOnce();
    // Our offer is cleared, and no hang-up is sent: it would end their new call there.
    expect(call.publishedKinds()).toEqual(["o", null]);
    expect(lines(call)).toEqual(["call_started", "call_ended", "call_received"]);
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_received", false, undefined, again);

    act(() => { vi.advanceTimersByTime(CONNECT_TIMEOUT_MS); });
    await settle();

    expect(call.result.current.callState).toBe("incoming");
    expect(lines(call)).not.toContain("call_failed");
    expect(call.result.current.noPath).toBe(false);
    expect(call.publishedKinds()).not.toContain("h");
  });

  it("the new call rings to be answered: Answer answers the newer offer", async () => {
    const call = renderCall();
    await connecting(call);
    act(() => { vi.advanceTimersByTime(1000); });
    const again = Date.now();
    call.receive(remote.offer(again));
    await settle();

    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[devices.userMedia.length - 1].grant();
    await settle();

    const published = call.published.filter((signal): signal is string => signal !== null).map((s) => JSON.parse(s) as { t: string; o?: number });
    expect(published.find((signal) => signal.t === "a")).toMatchObject({ t: "a", o: again });
    expect(call.result.current.callState).toBe("connecting");
  });

  it("an offer no newer than their answer (one heard again) changes nothing: our call still connects", async () => {
    const call = renderCall();
    const { pc, answeredAt } = await connecting(call);

    call.receive(remote.offer(answeredAt - 1));
    call.receive(remote.offer(answeredAt));
    await settle();

    expect(call.result.current.callState).toBe("connecting");
    expect(pc.close).not.toHaveBeenCalled();
    expect(call.publishedKinds()).toEqual(["o"]);
    expect(lines(call)).toEqual(["call_started"]);

    act(() => { pc.setIceState("connected"); pc.setConnectionState("connected"); });
    expect(call.result.current.callState).toBe("connected");
  });
});
