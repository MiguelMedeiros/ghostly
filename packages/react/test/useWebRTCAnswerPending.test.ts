// covers: calls.audio, calls.cancel

import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";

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

const lines = (call: ReturnType<typeof renderCall>) => call.addCallEventMessage.mock.calls.map(([type]) => type);

async function offered(call: ReturnType<typeof renderCall>) {
  act(() => { void call.result.current.startCall(false); });
  devices.userMedia[0].grant();
  await settle();
  return FakePeerConnection.instances[0];
}

function holdRemoteDescription(pc: FakePeerConnection) {
  const held = deferred<void>();
  const real = pc.setRemoteDescription.bind(pc);
  pc.setRemoteDescription = async (description: RTCSessionDescriptionInit) => {
    await held.promise;
    await real(description);
  };
  return held;
}

describe("signals while the connection is applying the contact's answer", () => {
  it("takes a newer offer when the contact reloads and calls again while their answer is being applied", async () => {
    const call = renderCall();
    const pc = await offered(call);
    const held = holdRemoteDescription(pc);

    call.receive(remote.answer(Date.now() + 10));
    const redialTs = Date.now() + 20;
    call.receive(remote.offer(redialTs));
    held.resolve();
    await settle();

    expect(call.result.current.callState).toBe("incoming");
    expect(call.result.current.ringingOffer?.ts).toBe(redialTs);
    expect(lines(call)).toEqual(["call_started", "call_ended", "call_received"]);
    expect(pc.closed).toBe(true);
  });

  it("records call_ended instead of call_rejected or call_cancelled when either side hangs up while the answer is being applied", async () => {
    const remoteHangUp = renderCall();
    const pc1 = await offered(remoteHangUp);
    const held1 = holdRemoteDescription(pc1);

    remoteHangUp.receive(remote.answer(Date.now() + 10));
    remoteHangUp.receive(remote.hangUp(Date.now() + 20));
    held1.resolve();
    await settle();

    expect(remoteHangUp.result.current.callState).toBe("idle");
    expect(lines(remoteHangUp)).toEqual(["call_started", "call_ended"]);

    const localHangUp = renderCall();
    act(() => { void localHangUp.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    const pc2 = FakePeerConnection.instances[1];
    const held2 = holdRemoteDescription(pc2);

    localHangUp.receive(remote.answer(Date.now() + 30));
    act(() => localHangUp.result.current.hangUp());
    held2.resolve();
    await settle();

    expect(localHangUp.result.current.callState).toBe("idle");
    expect(lines(localHangUp)).toEqual(["call_started", "call_ended"]);
  });

  it("ignores a duplicate answer while the first answer is still being applied", async () => {
    const call = renderCall();
    const pc = await offered(call);
    let setCalls = 0;
    const held = deferred<void>();
    const real = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = async (description: RTCSessionDescriptionInit) => {
      setCalls++;
      if (setCalls > 1) throw new DOMException("Concurrent setRemoteDescription", "InvalidStateError");
      await held.promise;
      await real(description);
    };

    call.receive(remote.answer(Date.now() + 10));
    call.receive(remote.answer(Date.now() + 15));
    held.resolve();
    await settle();

    expect(setCalls).toBe(1);
    expect(call.result.current.callState).toBe("connecting");
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("sets noPath when the contact reports unreachable while their answer is still being applied", async () => {
    const call2 = renderCall();
    const pc2 = await offered(call2);
    const held2 = holdRemoteDescription(pc2);

    call2.receive(remote.answer(Date.now() + 30));
    call2.receive(JSON.stringify({ ...JSON.parse(remote.hangUp(Date.now() + 40)), r: "u" }));
    held2.resolve();
    await settle();

    expect(call2.result.current.callState).toBe("idle");
    expect(call2.result.current.noPath).toBe(true);
    expect(lines(call2)).toEqual(["call_started", "call_failed"]);
  });

  it("treats a decline arriving after a backward device clock step while ringing as call_rejected", async () => {
    const call = renderCall();
    await offered(call);

    // Device clock steps back 10 s via NTP while our call is ringing:
    vi.setSystemTime(Date.now() - 10_000);
    act(() => { vi.advanceTimersByTime(2_000); });
    const now = Date.now();
    call.receive(JSON.stringify({ ...JSON.parse(remote.hangUp(now + 50_000)), at: now }));

    expect(call.result.current.callState).toBe("idle");
    expect(lines(call)).toEqual(["call_started", "call_rejected"]);
  });
});
