// covers: calls.audio, calls.decline
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";
import { MEDIA_PROBLEM_SHOWN_MS } from "../src/useWebRTC";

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

const denied = () => new DOMException("Permission denied", "NotAllowedError");

/** The contact's call, answered here with the microphone refused: it fails, and "Microphone blocked" shows. */
async function answeredWithoutMic(call: ReturnType<typeof renderCall>) {
  call.receive(remote.offer(Date.now()));
  await settle();
  act(() => { void call.result.current.acceptCall(false); });
  devices.userMedia[0].deny(denied());
  await settle();
  expect(call.result.current.callState).toBe("idle");
  expect(call.result.current.mediaProblem).toBe("denied");
}

/**
 * Why the microphone could not be used is about the call it failed, for MEDIA_PROBLEM_SHOWN_MS. The contact calling
 * back within that time (their app said the call failed) showed it over their ringing call and in that call's window
 * once answered, and the chat took that call's end for one its notice already said: a declined or missed call back
 * went unsaid, and the lock screen said "Microphone blocked" for it.
 */
describe("a microphone's notice, when a call comes or starts while it shows", () => {
  it("goes when the contact's call rings in, and does not come back when that call ends", async () => {
    const call = renderCall();
    await answeredWithoutMic(call);

    act(() => { vi.advanceTimersByTime(2000); });
    call.receive(remote.offer(Date.now()));
    await settle();
    expect(call.result.current.callState).toBe("incoming");
    expect(call.result.current.mediaProblem).toBeNull();

    // Declined inside what was left of the 8 s: nothing says the microphone was blocked, then or later.
    act(() => { call.result.current.rejectCall(); });
    await settle();
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.mediaProblem).toBeNull();
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS); });
    expect(call.result.current.mediaProblem).toBeNull();
  });

  it("stays gone while the contact's call is answered with the microphone, past its own time", async () => {
    const call = renderCall();
    await answeredWithoutMic(call);

    act(() => { vi.advanceTimersByTime(1000); });
    call.receive(remote.offer(Date.now()));
    await settle();
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[1].grant();
    await settle();
    expect(call.result.current.callState).toBe("connecting");
    expect(call.result.current.mediaProblem).toBeNull();

    act(() => FakePeerConnection.instances[FakePeerConnection.instances.length - 1].setIceState("connected"));
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.mediaProblem).toBeNull();
  });

  it("goes when a call is placed, and the new call's own refusal shows", async () => {
    const call = renderCall();
    await answeredWithoutMic(call);

    act(() => { vi.advanceTimersByTime(1000); });
    act(() => { void call.result.current.startCall(false); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.result.current.mediaProblem).toBeNull();
    devices.userMedia[1].deny(denied());
    await settle();
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.mediaProblem).toBe("denied");
  });

  it("still shows its whole time when no call comes", async () => {
    const call = renderCall();
    await answeredWithoutMic(call);
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS - 1); });
    expect(call.result.current.mediaProblem).toBe("denied");
    act(() => { vi.advanceTimersByTime(1); });
    expect(call.result.current.mediaProblem).toBeNull();
  });
});

/** A call connected both ways, from here. */
async function connectedCall() {
  const call = renderCall();
  act(() => { void call.result.current.startCall(false); });
  devices.userMedia[0].grant();
  await settle();
  call.receive(remote.answer(Date.now() + 1));
  await settle();
  act(() => FakePeerConnection.instances[0].setIceState("connected"));
  return call;
}

/** The contact hangs up, while the camera's prompt or the screen picker is still open here. */
async function hungUpByContact(call: ReturnType<typeof renderCall>) {
  act(() => { vi.advanceTimersByTime(1000); });
  call.receive(JSON.stringify({ t: "h", ts: Date.now() }));
  await settle();
  expect(call.result.current.callState).toBe("idle");
}

/**
 * The camera's prompt or the screen picker answered after the call ended is about a call no longer on: granted, what it
 * gave is let go and nobody is told, and refused it says nothing either. "Camera blocked" showed over a chat with no
 * call, and the screen's failure stayed for its 8 s, in the window of a call placed meanwhile.
 */
describe("a camera or screen asked for in a call that ends while the prompt is open", () => {
  it("refused after the contact hung up, says nothing", async () => {
    const call = await connectedCall();
    act(() => { void call.result.current.toggleVideo(); });
    await hungUpByContact(call);
    devices.userMedia[devices.userMedia.length - 1].deny(denied());
    await settle();
    expect(call.result.current.mediaProblem).toBeNull();
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("a screen picker that fails after the contact hung up leaves no error for the next call", async () => {
    const call = await connectedCall();
    act(() => { void call.result.current.toggleScreenShare(); });
    await hungUpByContact(call);
    devices.displayMedia[devices.displayMedia.length - 1].deny(new DOMException("Could not start video source", "NotReadableError"));
    await settle();
    expect(call.result.current.screenShareError).toBeNull();
    act(() => { void call.result.current.startCall(false); });
    expect(call.result.current.screenShareError).toBeNull();
    expect(call.onError).not.toHaveBeenCalled();
  });
});
