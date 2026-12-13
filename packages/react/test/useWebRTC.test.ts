import { act } from "@testing-library/react";
import { CALL_SIGNAL_MAX_AGE_MS, parseCallSignal } from "@ghostly/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, FakePeerConnection, installWebRTCFakes, remote, type FakeMediaDevices } from "./fakes";
import { renderCall, settle } from "./harness";
import { MAX_RESTARTS, MEDIA_PROBLEM_SHOWN_MS, NO_ANSWER_SHOWN_MS, QUICK_REDIAL_MS, RESTART_GRACE_MS, RING_MS, mediaProblem } from "../src/useWebRTC";

// covers: calls.audio, calls.video, calls.cancel, calls.decline, calls.end-and-answer, calls.media-blocked, calls.screen-share, calls.upgrade

let devices: FakeMediaDevices;
let uninstall: () => void;

beforeEach(() => {
  // The hang-up clears the record 5 s later and ICE gathering has a 10 s cap: neither is waited for for real.
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
  ({ devices, uninstall } = installWebRTCFakes());
});

afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

const denied = () => new DOMException("Permission denied", "NotAllowedError");

/** The call lines the chat was given, in order. */
const lines = (call: ReturnType<typeof renderCall>) => call.addCallEventMessage.mock.calls.map(([type]) => type);

/** Places an audio call and gets it to the offer, with the microphone granted. */
async function offered(call: ReturnType<typeof renderCall>) {
  act(() => { void call.result.current.startCall(false); });
  const stream = devices.userMedia[0].grant();
  await settle();
  return { stream, pc: FakePeerConnection.instances[0] };
}

describe("placing a call", () => {
  it("publishes an offer once the microphone is granted, with a video section an audio call can grow into", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });

    expect(call.result.current.callState).toBe("offering");
    expect(call.fastPoll()).toBe(true);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_started", false);
    expect(devices.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    expect(call.published).toEqual([]);

    const stream = devices.userMedia[0].grant();
    await settle();

    const pc = FakePeerConnection.instances[0];
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(pc.getTransceivers().map((t) => t.receiver.track.kind)).toEqual(["audio", "video"]);
    expect(call.result.current.localStream).toBe(stream);
    expect(call.publishedKinds()).toEqual(["o"]);
    // No trickle ICE: the candidates travel inside the offer, so none can arrive before a description.
    const offer = JSON.parse(call.published[0]!);
    expect(offer).toMatchObject({ t: "o", u: "fake", s: "actpass", v: 0, m: ["a", "v"] });
    expect(offer.c).toHaveLength(2);
  });

  it("applies the peer's answer and connects when ICE does", async () => {
    const call = renderCall();
    const { pc } = await offered(call);

    call.receive(remote.answer(Date.now() + 1));
    await settle();
    expect(pc.remoteDescription?.type).toBe("answer");
    expect(call.result.current.callState).toBe("connecting");

    act(() => pc.setIceState("connected"));
    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.canSendVideo).toBe(true);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_connected", false);
    expect(call.fastPoll()).toBe(false);
  });

  // Reported 2026-10-01: a contact whose clock is two minutes off. The answer of a callee whose clock was behind by
  // longer than it took to answer was dated "before the offer" and dropped: the call rang on until it gave up.
  it("takes the answer that names our offer from a contact whose clock is two minutes behind", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const mine = JSON.parse(call.published[0]!) as { ts: number };
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(mine.ts - 2 * 60_000)), o: mine.ts, at: Date.now() }));
    await settle();
    expect(pc.remoteDescription?.type).toBe("answer");
    expect(call.result.current.callState).toBe("connecting");
  });

  it("leaves an answer that names another offer alone, however new it reads", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const mine = JSON.parse(call.published[0]!) as { ts: number };
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(Date.now() + 1)), o: mine.ts - 30_000, at: Date.now() }));
    await settle();
    expect(pc.remoteDescription).toBeNull();
    expect(call.result.current.callState).toBe("offering");
  });

  it("takes an answer that names no offer (an app up to 1.0.2) when it was heard after ours went out, its clock behind or not", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const mine = JSON.parse(call.published[0]!) as { ts: number };
    // With nothing to say when it was heard (a record's signal), its own time decides, as before: not taken.
    call.receive(remote.answer(mine.ts - 30_000));
    await settle();
    expect(pc.remoteDescription).toBeNull();
    vi.advanceTimersByTime(1_000);
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(mine.ts - 29_000)), at: Date.now() }));
    await settle();
    expect(pc.remoteDescription?.type).toBe("answer");
  });

  it("a signal dated a day ahead is not taken, and the contact's answer and hang-up after it still are", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const mine = JSON.parse(call.published[0]!) as { ts: number };
    call.receive(JSON.stringify({ ...JSON.parse(remote.hangUp(Date.now() + 24 * 60 * 60_000)), at: Date.now() }));
    expect(call.result.current.callState).toBe("offering");
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(Date.now() + 1)), o: mine.ts, at: Date.now() }));
    await settle();
    expect(pc.remoteDescription?.type).toBe("answer");
    call.receive(JSON.stringify({ ...JSON.parse(remote.hangUp(Date.now() + 2)), at: Date.now() }));
    expect(call.result.current.callState).toBe("idle");
  });

  it("ICE connecting before the answer's description comes back stays connected, with its video lane open", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    // Two apps on one Mac, in WebKit: ICE is up before the promise returns, and the lane's direction is not settled yet.
    const apply = pc.setRemoteDescription.bind(pc);
    vi.spyOn(pc, "setRemoteDescription").mockImplementation(async (description) => {
      pc.setIceState("connected");
      await apply(description);
    });

    call.receive(remote.answer(Date.now() + 1));
    await settle();

    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.canSendVideo).toBe(true);
    expect(call.result.current.canShareScreen).toBe(true);
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_connected")).toHaveLength(1);
  });

  it("a video call answered with the video lane closed (a bot that takes no picture) keeps the camera button until the camera is off", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    const stream = devices.userMedia[0].grant();
    await settle();
    const pc = FakePeerConnection.instances[0];
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(Date.now() + 1)), vr: 0 }));
    await settle();
    act(() => pc.setIceState("connected"));

    // Nothing can be sent or shared, but the camera captured for the call is still on, for the self-view.
    expect(call.result.current.canShareScreen).toBe(false);
    expect(call.result.current.isVideoOff).toBe(false);
    expect(call.result.current.canSendVideo).toBe(true);

    const camera = stream.getVideoTracks()[0];
    await act(() => call.result.current.toggleVideo());

    expect(camera.stop).toHaveBeenCalled();
    expect(call.result.current.isVideoOff).toBe(true);
    expect(call.result.current.localStream!.getVideoTracks()).toEqual([]);
    // With the camera off there is nothing left to turn on that the contact would see.
    expect(call.result.current.canSendVideo).toBe(false);
    expect(call.result.current.callState).toBe("connected");
  });

  it("a hang-up while the answer's description is being applied leaves the call ended", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const applied = deferred<void>();
    vi.spyOn(pc, "setRemoteDescription").mockReturnValue(applied.promise);
    call.receive(remote.answer(Date.now() + 1));

    act(() => call.result.current.hangUp());
    applied.resolve();
    await settle();

    expect(call.result.current.callState).toBe("idle");
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("a description refused after the hang-up closed the connection is not reported as an error", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const applied = deferred<void>();
    vi.spyOn(pc, "setRemoteDescription").mockReturnValue(applied.promise);
    call.receive(remote.answer(Date.now() + 1));

    act(() => call.result.current.hangUp());
    applied.reject(new DOMException("The RTCPeerConnection is closed", "InvalidStateError"));
    await settle();

    expect(call.result.current.callState).toBe("idle");
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("hanging up closes the connection, stops the tracks, publishes a hang-up and clears it 5 s later", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(3000); });

    act(() => call.result.current.hangUp());

    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.localStream).toBeNull();
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_ended", false, 3000);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(call.publishedKinds()).toEqual(["o", "h", null]);
  });

  it("the end line keeps the time the call lasted when the device's clock is set forward or back meanwhile", async () => {
    const hour = 60 * 60_000;
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(3000); });
    vi.setSystemTime(Date.now() + hour);
    act(() => { vi.advanceTimersByTime(4000); });

    act(() => call.result.current.hangUp());
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_ended", false, 7000);

    // The contact going away ends the next one, the clock set back meanwhile: still its own length, never a negative one.
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => FakePeerConnection.instances[1].setIceState("connected"));
    act(() => { vi.advanceTimersByTime(2000); });
    vi.setSystemTime(Date.now() - 2 * hour);
    act(() => { vi.advanceTimersByTime(3000); });

    act(() => FakePeerConnection.instances[1].setIceState("failed"));
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_ended", false, 5000);
  });

  // The contact takes only a signal later than the last one it heard from this side (WISP 601, Time): one dated by a
  // clock set back since was dropped there. Cancel left the call ringing, and the next call did not ring at all.
  it("a hang-up, and the next call's offer, are dated after what this side said last though the device's clock was set back", async () => {
    const call = renderCall();
    await offered(call);
    const offer = JSON.parse(call.published[0]!) as { ts: number };
    vi.setSystemTime(Date.now() - 60_000);

    act(() => call.result.current.hangUp());
    const hangUp = JSON.parse(call.published[1]!) as { t: string; ts: number };
    expect(hangUp.t).toBe("h");
    expect(hangUp.ts).toBeGreaterThan(offer.ts);

    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    const next = JSON.parse(call.published[call.published.length - 1]!) as { t: string; ts: number };
    expect(next.t).toBe("o");
    expect(next.ts).toBeGreaterThan(hangUp.ts);
  });

  // A signal read from the call record carries no `at`: a contact takes it only CALL_SIGNAL_MAX_AGE_MS ahead of its own
  // clock. Dated after what was said last, a hang-up and the next call after a clock set back further would be refused.
  it("a clock set back by more than a contact takes ahead of its own dates what this side says by the clock again", async () => {
    const call = renderCall();
    await offered(call);
    vi.setSystemTime(Date.now() - 3 * 60_000);

    act(() => call.result.current.hangUp());
    expect(JSON.parse(call.published[1]!)).toMatchObject({ t: "h", ts: Date.now() });
    expect(parseCallSignal(call.published[1]!, Date.now())).toMatchObject({ t: "h" });

    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    const next = call.published[call.published.length - 1]!;
    expect(parseCallSignal(next, Date.now())).toMatchObject({ t: "o" });
  });

  it.each([
    ["at", CALL_SIGNAL_MAX_AGE_MS, false],
    ["1 ms under", CALL_SIGNAL_MAX_AGE_MS - 1, true],
  ])("a clock set back %s CALL_SIGNAL_MAX_AGE_MS: the hang-up is dated after the offer only under it", async (_, back, after) => {
    const call = renderCall();
    await offered(call);
    const offer = JSON.parse(call.published[0]!) as { ts: number };
    vi.setSystemTime(offer.ts - back);
    act(() => call.result.current.hangUp());
    expect(JSON.parse(call.published[1]!)).toMatchObject({ t: "h", ts: after ? offer.ts + 1 : Date.now() });
  });

  // The offer's `ts` is dated after what this side said last, ahead of its clock: when the contact's signal was heard
  // here (`at`, this clock) is held against when the offer went out on this clock.
  it("the contact's decline of a call placed after the clock was set back is a declined call", async () => {
    const call = renderCall();
    await offered(call);
    vi.setSystemTime(Date.now() - 60_000);
    act(() => call.result.current.hangUp());
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    expect(call.result.current.callState).toBe("offering");

    act(() => { vi.advanceTimersByTime(5000); });
    call.receive(JSON.stringify({ ...JSON.parse(remote.hangUp(Date.now())), at: Date.now() }));
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_rejected", false);
    expect(call.result.current.callState).toBe("idle");
  });

  it("an answer that names no offer (an app up to 1.0.2), to a call placed after the clock was set back, connects", async () => {
    const call = renderCall();
    await offered(call);
    vi.setSystemTime(Date.now() - 60_000);
    act(() => call.result.current.hangUp());
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();

    act(() => { vi.advanceTimersByTime(5000); });
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(Date.now())), at: Date.now() }));
    await settle();
    expect(FakePeerConnection.instances[1].remoteDescription?.type).toBe("answer");
    expect(call.result.current.callState).toBe("connecting");
  });

  it("an answer that names its offer, to a call placed after the clock was set back, connects", async () => {
    const call = renderCall();
    await offered(call);
    vi.setSystemTime(Date.now() - 60_000);
    act(() => call.result.current.hangUp());
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    const offer = JSON.parse(call.published[call.published.length - 1]!) as { ts: number };
    expect(offer.ts).toBeGreaterThan(Date.now());

    act(() => { vi.advanceTimersByTime(5000); });
    call.receive(JSON.stringify({ ...JSON.parse(remote.answer(Date.now())), o: offer.ts, at: Date.now() }));
    await settle();
    expect(FakePeerConnection.instances[1].remoteDescription?.type).toBe("answer");
    expect(call.result.current.callState).toBe("connecting");
  });

  it("a call nobody answers hangs up after RING_MS and says \"No answer\" for a while", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);

    act(() => { vi.advanceTimersByTime(RING_MS - 1); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.result.current.noAnswer).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });

    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(true);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.addCallEventMessage).not.toHaveBeenCalledWith("call_ended", expect.anything(), expect.anything());
    // The caller's chat keeps a line for it, as the side it rang keeps "Missed call".
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_unanswered", false);

    act(() => { vi.advanceTimersByTime(NO_ANSWER_SHOWN_MS); });
    expect(call.result.current.noAnswer).toBe(false);
  });

  it("a call cancelled while it rings keeps a cancelled line, with no length", async () => {
    const call = renderCall();
    await offered(call);
    act(() => { vi.advanceTimersByTime(3000); });

    act(() => call.result.current.hangUp());

    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(lines(call)).toEqual(["call_started", "call_cancelled"]);
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_cancelled", false);
  });

  it("the contact declining our ringing call ends it here with a declined line", async () => {
    const call = renderCall();
    const { pc } = await offered(call);

    call.receive(remote.hangUp(Date.now() + 1));

    expect(call.result.current.callState).toBe("idle");
    expect(pc.close).toHaveBeenCalledOnce();
    expect(devices.liveTracks()).toEqual([]);
    // Nothing more to say: their hang-up is the last word.
    expect(call.publishedKinds()).toEqual(["o", null]);
    expect(lines(call)).toEqual(["call_started", "call_rejected"]);
  });

  it("an answered call hung up while it still connects keeps an end line, with no length", async () => {
    const call = renderCall();
    await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    expect(call.result.current.callState).toBe("connecting");

    call.receive(remote.hangUp(Date.now() + 2));

    expect(call.result.current.callState).toBe("idle");
    expect(lines(call)).toEqual(["call_started", "call_ended"]);
  });

  it("an answered call does not ring out", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));

    act(() => { vi.advanceTimersByTime(RING_MS * 2); });

    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.noAnswer).toBe(false);
    expect(call.publishedKinds()).toEqual(["o"]);
  });

  it("the peer hanging up a connected call ends it here without a hang-up of our own", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));

    call.receive(remote.hangUp(Date.now() + 2));

    expect(call.result.current.callState).toBe("idle");
    expect(pc.close).toHaveBeenCalledOnce();
    expect(devices.liveTracks()).toEqual([]);
    expect(call.publishedKinds()).toEqual(["o", null]);
  });

  it("a connected call whose contact went away (a closed tab, a reload) ends with its line, as a hang-up does", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(4000); });

    act(() => pc.setIceState("failed"));

    expect(call.result.current.callState).toBe("idle");
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_ended", false, 4000);

    // The next call is a call of its own: connected again, ended once more.
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].grant();
    await settle();
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => FakePeerConnection.instances[1].setIceState("connected"));
    act(() => call.result.current.hangUp());
    expect(call.addCallEventMessage.mock.calls.map(([type]) => type).filter((t) => t === "call_connected" || t === "call_ended")).toEqual(["call_connected", "call_ended", "call_connected", "call_ended"]);
  });

  it.each(["ghostly-departing", "pagehide"])("the app closing mid-call (%s) hangs up, with the call's end line", async (event) => {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(2000); });

    act(() => { window.dispatchEvent(new Event(event)); });

    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_ended", false, 2000);
  });

  it("the app closing while our call rings cancels it, as a hang-up does", async () => {
    const call = renderCall();
    await offered(call);
    act(() => { window.dispatchEvent(new Event("ghostly-departing")); });
    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(lines(call)).toEqual(["call_started", "call_cancelled"]);
  });

  it("a call that never connected and fails ends with no line", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("failed"));
    expect(call.result.current.callState).toBe("idle");
    expect(call.addCallEventMessage).not.toHaveBeenCalledWith("call_ended", expect.anything(), expect.anything());
  });
});

describe("both calling at once", () => {
  /** Their offer, with `patch` over the usual one (an earlier or later timestamp, another fingerprint). */
  const theirOffer = (ts: number, f?: string) => JSON.stringify({ ...JSON.parse(remote.offer(ts)), ...(f ? { f } : {}) });
  const ours = (call: ReturnType<typeof renderCall>) => JSON.parse(call.published.find((s) => s && JSON.parse(s).t === "o")!) as { ts: number; f: string };

  it("an earlier offer from the contact wins: ours is dropped without a hang-up, and theirs rings", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    const mine = ours(call);

    call.receive(theirOffer(mine.ts - 1));

    expect(call.result.current.callState).toBe("incoming");
    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_received", false, undefined, expect.any(Number));
    // A hang-up would end the winner's call on the other side.
    expect(call.publishedKinds()).toEqual(["o"]);
    // Our attempt's "call started" goes: the chat keeps the winning call's lines only, as the contact's does.
    const started = call.addCallEventMessage.mock.results[call.addCallEventMessage.mock.calls.findIndex(([type]) => type === "call_started")].value;
    expect(call.removeCallEventMessage).toHaveBeenCalledExactlyOnceWith(started);

    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[1].grant();
    await settle();
    expect(call.publishedKinds()).toEqual(["o", "a"]);
    expect(call.result.current.callState).toBe("connecting");
  });

  it("their offer while ours still waits for the microphone wins: our attempt leaves no line and no offer", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });

    call.receive(theirOffer(Date.now()));
    devices.userMedia[0].grant();
    await settle();

    expect(call.result.current.callState).toBe("incoming");
    expect(call.publishedKinds()).toEqual([]);
    expect(call.removeCallEventMessage).toHaveBeenCalledExactlyOnceWith(call.addCallEventMessage.mock.results[0].value);
  });

  it("a later offer from the contact loses: ours keeps ringing them", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    const mine = ours(call);

    call.receive(theirOffer(mine.ts + 1));

    expect(call.result.current.callState).toBe("offering");
    expect(pc.close).not.toHaveBeenCalled();
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_received")).toEqual([]);
    expect(call.removeCallEventMessage).not.toHaveBeenCalled();
    // Their answer to ours still connects the call.
    call.receive(remote.answer(mine.ts + 2));
    await settle();
    expect(call.result.current.callState).toBe("connecting");
  });

  it("at the same millisecond the lower fingerprint wins: ours when it is lower", async () => {
    const call = renderCall();
    await offered(call);
    const mine = ours(call);
    call.receive(theirOffer(mine.ts, "ff".repeat(32)));
    expect(call.result.current.callState).toBe("offering");
  });

  it("at the same millisecond the lower fingerprint wins: theirs when it is lower", async () => {
    const call = renderCall();
    await offered(call);
    const mine = ours(call);
    call.receive(theirOffer(mine.ts, "00".repeat(32)));
    expect(call.result.current.callState).toBe("incoming");
  });

  // Both call back at once right after a call that found no path: the failed call's offer time was still taken as
  // ours, so their newer offer lost here while ours, sent later, lost there, and neither side rang.
  it("after a call that failed, their offer while ours still waits for the microphone wins", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("failed"));
    expect(call.result.current.callState).toBe("idle");

    vi.advanceTimersByTime(10_000);
    act(() => { void call.result.current.startCall(false); });
    call.receive(theirOffer(Date.now()));
    devices.userMedia[1].grant();
    await settle();

    expect(call.result.current.callState).toBe("incoming");
    expect(call.publishedKinds().filter((kind) => kind === "o")).toHaveLength(1);
  });

  it("an offer arriving while ours is still gathering wins: ours is never sent", async () => {
    FakePeerConnection.holdGathering = true;
    const call = renderCall();
    const { pc } = await offered(call);

    call.receive(theirOffer(Date.now()));
    expect(call.result.current.callState).toBe("incoming");

    act(() => pc.finishGathering());
    await settle();
    expect(call.published).toEqual([]);
    expect(call.result.current.callState).toBe("incoming");
  });
});

describe("answering a call", () => {
  it("rings for an incoming offer and answers with our half of the video lane open", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    expect(call.result.current.callState).toBe("incoming");
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_received", false, undefined, expect.any(Number));

    act(() => { void call.result.current.acceptCall(false); });
    expect(call.result.current.callState).toBe("answering");
    devices.userMedia[0].grant();
    await settle();

    const pc = FakePeerConnection.instances[0];
    expect(pc.remoteDescription?.type).toBe("offer");
    expect(pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.direction).toBe("sendrecv");
    expect(call.publishedKinds()).toEqual(["a"]);
    expect(call.result.current.callState).toBe("connecting");
  });

  it("names the offer it answers, and rings for one whose sender's clock is nine minutes off once the engine heard it come", async () => {
    const call = renderCall();
    const theirs = Date.now() + 9 * 60_000;
    // As a record's signal, with only its own time: stale, as before.
    call.receive(remote.offer(theirs));
    expect(call.result.current.callState).toBe("idle");
    call.receive(JSON.stringify({ ...JSON.parse(remote.offer(theirs + 1)), at: Date.now() }));
    expect(call.result.current.callState).toBe("incoming");
    // The call's line keeps the offer's own time: that is what makes it the same line when the offer is heard again.
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_received", false, undefined, theirs + 1);
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[0].grant();
    await settle();
    expect(JSON.parse(call.published[0]!)).toMatchObject({ t: "a", o: theirs + 1 });
  });

  it("ICE connecting while our answer is still gathering stays connected once the answer goes out", async () => {
    FakePeerConnection.holdGathering = true;
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[0].grant();
    await settle();
    const pc = FakePeerConnection.instances[0];

    act(() => pc.setIceState("connected"));
    act(() => pc.finishGathering());
    await settle();

    expect(call.publishedKinds()).toEqual(["a"]);
    expect(call.result.current.callState).toBe("connected");
  });

  it("the app closing while a call rings here sends nothing: the caller's ring runs out", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { window.dispatchEvent(new Event("ghostly-departing")); });
    expect(call.result.current.callState).toBe("incoming");
    expect(call.publishedKinds()).toEqual([]);
  });

  it("declining publishes a hang-up and never asks for the microphone", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));

    act(() => call.result.current.rejectCall());

    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_rejected", false);
    expect(call.addCallEventMessage).not.toHaveBeenCalledWith("call_ended", expect.anything(), expect.anything());
    expect(devices.getUserMedia).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["h"]);
    expect(call.fastPoll()).toBe(false);
  });

  it("stops ringing when the caller gives up before we answer", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));

    call.receive(remote.hangUp(Date.now() + 1));

    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual([null]);
    expect(devices.getUserMedia).not.toHaveBeenCalled();
    // It never connected, so there is no "call ended" line in the chat: a missed call instead.
    expect(call.addCallEventMessage).not.toHaveBeenCalledWith("call_ended", expect.anything(), expect.anything());
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_missed", false, undefined, expect.any(Number));
  });

  it("an offer heard again after the app reopened rings with the same call: its lines are the same lines", () => {
    const ts = Date.now();
    const first = renderCall();
    first.receive(remote.offer(ts));
    first.unmount();
    // The app reopened while it rang: the contact's record still holds the offer.
    const again = renderCall();
    again.receive(remote.offer(ts));
    act(() => { vi.advanceTimersByTime(RING_MS); });

    const received = [...first.addCallEventMessage.mock.calls, ...again.addCallEventMessage.mock.calls].filter(([type]) => type === "call_received");
    expect(received).toEqual([["call_received", false, undefined, ts], ["call_received", false, undefined, ts]]);
    expect(again.addCallEventMessage).toHaveBeenLastCalledWith("call_missed", false, undefined, ts);
  });

  it("stops ringing on its own after RING_MS, with a missed call and nothing sent", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    expect(call.result.current.callState).toBe("incoming");

    act(() => { vi.advanceTimersByTime(RING_MS - 1); });
    expect(call.result.current.callState).toBe("incoming");
    act(() => { vi.advanceTimersByTime(1); });

    expect(call.result.current.callState).toBe("idle");
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_missed", false, undefined, expect.any(Number));
    expect(call.publishedKinds()).not.toContain("h");
    expect(call.fastPoll()).toBe(false);
    // The caller's hang-up, arriving later, adds no second line.
    call.receive(remote.hangUp(Date.now()));
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_missed")).toHaveLength(1);
  });

  // The extension's tabs share one engine, and the call rang in each: the one that answered wrote the lines and sent the
  // answer. The others rang on and then wrote "Missed call" into that history, with the call on.
  it("stops ringing, with no line and nothing sent, once another page answered or declined it", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    expect(call.result.current.callState).toBe("incoming");

    call.handledElsewhere();

    expect(call.result.current.callState).toBe("idle");
    expect(call.fastPoll()).toBe(false);
    act(() => { vi.advanceTimersByTime(RING_MS * 2); });
    expect(lines(call)).toEqual(["call_received"]);
    // Not even a cleared record: it would take back the answer the other page sent.
    expect(call.published).toEqual([]);
    // The call's later signals (its picture, its end) start nothing here.
    call.receive(remote.hangUp(Date.now() + 1));
    expect(call.result.current.callState).toBe("idle");
    expect(lines(call)).toEqual(["call_received"]);
  });

  // This page declined a call, and the contact rang right back: the page that answered that one sent its answer, which
  // the decline's leftover clearing, five seconds on, would take back.
  it("a call answered elsewhere is not taken back by this page's earlier hang-up clearing its signal", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => call.result.current.rejectCall());
    expect(call.publishedKinds()).toEqual(["h"]);
    act(() => { vi.advanceTimersByTime(1000); });
    call.receive(remote.offer(Date.now()));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(call.result.current.callState).toBe("incoming");
    call.published.length = 0;

    call.handledElsewhere();
    act(() => { vi.advanceTimersByTime(5000); });

    expect(call.published).toEqual([]);
  });

  it("a call on here is not ended by another page's answer elsewhere", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));

    call.handledElsewhere();

    expect(call.result.current.callState).toBe("connected");
    expect(call.publishedKinds()).toEqual(["o"]);
  });

  it("a contact ringing again faster than a person redials after a missed call does not ring: each call is kept as missed", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));

    // A bot looping call/hang-up: 20 offers, 50 ms apart.
    const burst: number[] = [];
    for (let i = 0; i < 20; i++) {
      act(() => { vi.advanceTimersByTime(50); });
      const ts = Date.now();
      burst.push(ts);
      call.receive(remote.offer(ts));
      expect(call.result.current.callState).toBe("idle");
      call.receive(remote.hangUp(ts + 1));
    }

    expect(call.fastPoll()).toBe(false);
    expect(call.publishedKinds()).toEqual([null]);
    expect(lines(call).filter((type) => type === "call_received")).toHaveLength(1);
    const missed = call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_missed");
    expect(missed.slice(1)).toEqual(burst.map((ts) => ["call_missed", false, undefined, ts]));
  });

  it("a person's call placed again soon after they cancelled it rings: only a call that barely rang holds the next back", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    // It rang 3 s, then the caller cancelled it and placed a video call 1.2 s later (voice to video, a slip of the finger).
    act(() => { vi.advanceTimersByTime(3000); });
    call.receive(remote.hangUp(Date.now()));
    act(() => { vi.advanceTimersByTime(1200); });
    call.receive(remote.offer(Date.now()));

    expect(call.result.current.callState).toBe("incoming");
    expect(lines(call)).toEqual(["call_received", "call_missed", "call_received"]);
  });

  it("calling back while the contact's held-back call still rings there rings that call, not a second one crossing it", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));
    act(() => { vi.advanceTimersByTime(500); });
    const held = Date.now();
    call.receive(remote.offer(held));
    expect(call.result.current.callState).toBe("idle");
    const results = call.addCallEventMessage.mock.results;
    const missedLine = results[results.length - 1]!.value;

    // The person sees the missed call and calls back while it still rings the contact's side. A call of ours would
    // cross it: the contact's earlier offer wins the glare there, and this side already spent it, so neither rang.
    act(() => { vi.advanceTimersByTime(5000); });
    act(() => { void call.result.current.startCall(false); });
    expect(call.result.current.callState).toBe("incoming");
    expect(call.publishedKinds()).toEqual([null]);
    // Its line says it rang here, not that it was missed.
    expect(call.removeCallEventMessage).toHaveBeenCalledExactlyOnceWith(missedLine);
    expect(call.addCallEventMessage).toHaveBeenLastCalledWith("call_received", false, undefined, held);

    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[0].grant();
    await settle();
    expect(call.publishedKinds()).toEqual([null, "a"]);
    expect(call.result.current.callState).toBe("connecting");
  });

  it("tells each offer it holds back, and none it rings, so a handoff does not wait on a call that never rings", () => {
    const call = renderCall();
    const first = Date.now();
    call.receive(remote.offer(first));
    call.receive(remote.hangUp(first + 1));
    const held: number[] = [];
    for (let i = 0; i < 3; i++) {
      act(() => { vi.advanceTimersByTime(1900); });
      held.push(Date.now());
      call.receive(remote.offer(Date.now()));
    }

    expect(call.result.current.callState).toBe("idle");
    expect(call.offerHeld.mock.calls).toEqual(held.map((ts) => [ts]));
  });

  it("calling back once the held-back call stopped ringing places a call of its own", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));
    act(() => { vi.advanceTimersByTime(500); });
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));

    act(() => { void call.result.current.startCall(false); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.removeCallEventMessage).not.toHaveBeenCalled();
  });

  it("a call placed again once a person could have redialled rings", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));

    act(() => { vi.advanceTimersByTime(QUICK_REDIAL_MS); });
    call.receive(remote.offer(Date.now()));

    expect(call.result.current.callState).toBe("incoming");
    expect(lines(call)).toEqual(["call_received", "call_missed", "call_received"]);
  });

  it("a call that comes once a person could have redialled rings though the device's clock was set back after the missed one", () => {
    const call = renderCall();
    let theirs = Date.now();
    call.receive(remote.offer(theirs));
    call.receive(remote.hangUp(theirs + 1));
    // This side's clock goes back 90 s (the contact's does not), and the contact calls again 30 s later.
    vi.setSystemTime(Date.now() - 90_000);
    act(() => { vi.advanceTimersByTime(30_000); });
    theirs += 30_000;
    call.receive(remote.offer(theirs));

    expect(call.result.current.callState).toBe("incoming");
    expect(lines(call)).toEqual(["call_received", "call_missed", "call_received"]);
  });

  it("a call that rang a while holds nothing back though the device's clock was set back while it rang", () => {
    const call = renderCall();
    let theirs = Date.now();
    call.receive(remote.offer(theirs));
    act(() => { vi.advanceTimersByTime(3000); });
    vi.setSystemTime(Date.now() - 90_000);
    act(() => { vi.advanceTimersByTime(2000); });
    theirs += 5000;
    call.receive(remote.hangUp(theirs));
    act(() => { vi.advanceTimersByTime(1200); });
    theirs += 1200;
    call.receive(remote.offer(theirs));

    expect(call.result.current.callState).toBe("incoming");
    expect(lines(call)).toEqual(["call_received", "call_missed", "call_received"]);
  });

  it("calling back once the held-back call rang out there places a call of its own though the clock was set back", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    call.receive(remote.hangUp(Date.now() + 1));
    act(() => { vi.advanceTimersByTime(500); });
    call.receive(remote.offer(Date.now()));
    // Its hang-up never comes here; the clock goes back 90 s, and the person calls back past the held call's ring.
    vi.setSystemTime(Date.now() - 90_000);
    act(() => { vi.advanceTimersByTime(RING_MS + 1000); });

    act(() => { void call.result.current.startCall(false); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.removeCallEventMessage).not.toHaveBeenCalled();
  });

  it("a chat let go between a burst's calls (off screen, loaded only for its call) still holds the next one back", () => {
    const first = renderCall(undefined, undefined, {}, "chat-burst");
    first.receive(remote.offer(Date.now()));
    first.receive(remote.hangUp(Date.now() + 1));
    first.unmount();

    act(() => { vi.advanceTimersByTime(500); });
    const again = renderCall(undefined, undefined, {}, "chat-burst");
    again.receive(remote.offer(Date.now()));
    expect(again.result.current.callState).toBe("idle");
    expect(lines(again)).toEqual(["call_missed"]);

    // Another contact's chat knows nothing of it.
    const other = renderCall(undefined, undefined, {}, "chat-other");
    other.receive(remote.offer(Date.now()));
    expect(other.result.current.callState).toBe("incoming");
  });

  it("a call declined here does not hold the next ring back, nor does one that rang out", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => call.result.current.rejectCall());

    act(() => { vi.advanceTimersByTime(50); });
    call.receive(remote.offer(Date.now()));

    // The person said no to this call, not to every call: the next one rings.
    expect(call.result.current.callState).toBe("incoming");

    // A call that rang its whole minute was a person's: calling again at once (as its caller's "No answer" lets them) rings.
    act(() => { vi.advanceTimersByTime(RING_MS); });
    act(() => { vi.advanceTimersByTime(50); });
    call.receive(remote.offer(Date.now()));
    expect(call.result.current.callState).toBe("incoming");
  });

  it("an answered call is not missed when RING_MS passes", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[0].grant();
    await settle();
    expect(call.result.current.callState).toBe("connecting");
    act(() => FakePeerConnection.instances[0].setIceState("connected"));

    act(() => { vi.advanceTimersByTime(RING_MS); });

    expect(call.result.current.callState).toBe("connected");
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_missed")).toEqual([]);
  });

  it("an accept clicked twice asks for the microphone once", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));

    act(() => {
      void call.result.current.acceptCall(false);
      void call.result.current.acceptCall(false);
    });
    devices.userMedia[0].grant();
    await settle();

    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(call.publishedKinds()).toEqual(["a"]);
  });
});

/** Answers an incoming audio call and gets it to "connecting", with the microphone granted. */
async function answered(call: ReturnType<typeof renderCall>) {
  call.receive(remote.offer(Date.now()));
  act(() => { void call.result.current.acceptCall(false); });
  const stream = devices.userMedia[devices.userMedia.length - 1].grant();
  await settle();
  return { stream, pc: FakePeerConnection.instances[FakePeerConnection.instances.length - 1] };
}

describe("a headless caller starting over on a second offer", () => {
  it("a newer offer while our answer connects is answered on a new connection with the same microphone", async () => {
    const call = renderCall();
    const { stream, pc: first } = await answered(call);
    expect(call.result.current.callState).toBe("connecting");

    call.receive(remote.offer(Date.now() + 1));
    await settle();

    expect(first.close).toHaveBeenCalledOnce();
    expect(FakePeerConnection.instances).toHaveLength(2);
    const second = FakePeerConnection.instances[1];
    expect(second.remoteDescription?.type).toBe("offer");
    expect(second.getTransceivers().find((t) => t.receiver.track.kind === "audio")?.sender.track).toBe(stream.getAudioTracks()[0]);
    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    expect(call.publishedKinds()).toEqual(["a", "a"]);
    expect(call.result.current.callState).toBe("connecting");

    act(() => second.setIceState("connected"));
    expect(call.result.current.callState).toBe("connected");
    // The connection it replaced has nothing more to say.
    act(() => first.setIceState("failed"));
    expect(call.result.current.callState).toBe("connected");
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_connected")).toHaveLength(1);
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("our answered connection failing before it connected waits for the second offer", async () => {
    const call = renderCall();
    const { pc: first } = await answered(call);

    // The caller's libdatachannel refused our answer and failed the handshake: our side fails first.
    act(() => first.setIceState("failed"));
    expect(call.result.current.callState).toBe("connecting");
    expect(call.publishedKinds()).toEqual(["a"]);

    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS - 1000); });
    call.receive(remote.offer(Date.now()));
    await settle();
    const second = FakePeerConnection.instances[1];
    act(() => second.setIceState("connected"));
    expect(call.result.current.callState).toBe("connected");

    // The wait was cancelled by the new offer: nothing ends the call later.
    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.publishedKinds()).toEqual(["a", "a"]);
  });

  it("the handshake failing after ICE came up (the caller refused our answer) waits for the second offer too", async () => {
    const call = renderCall();
    const { pc: first } = await answered(call);
    act(() => first.setIceState("connected"));
    // The caller's DTLS rejected ours: the connection fails while ICE had said connected.
    act(() => first.setConnectionState("failed"));
    expect(call.result.current.callState).toBe("connected");
    expect(call.publishedKinds()).toEqual(["a"]);

    call.receive(remote.offer(Date.now() + 1));
    await settle();
    const second = FakePeerConnection.instances[1];
    act(() => { second.setIceState("connected"); second.setConnectionState("connected"); });
    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.publishedKinds()).toEqual(["a", "a"]);
  });

  it("gives up when no second offer comes, as a failed connection always did", async () => {
    const call = renderCall();
    const { stream, pc } = await answered(call);
    act(() => pc.setIceState("failed"));

    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS); });

    expect(call.result.current.callState).toBe("idle");
    // The caller is told the call could not connect, as a hang-up tells it, and the signal is taken back after.
    expect(call.publishedKinds()).toEqual(["a", "h"]);
    expect(JSON.parse(call.published[call.published.length - 1]!)).toMatchObject({ t: "h", r: "u" });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(call.publishedKinds()).toEqual(["a", "h", null]);
    expect(stream.getTracks().every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    expect(call.fastPoll()).toBe(false);
  });

  it("starts over as many times as the caller offers again: a refusal on the new connection too is not the end", async () => {
    const call = renderCall();
    const { pc: first } = await answered(call);
    // The caller's libdatachannel refuses our answer on its first two connections (the same race, twice in a row).
    act(() => first.setIceState("failed"));
    call.receive(remote.offer(Date.now() + 1));
    await settle();
    act(() => FakePeerConnection.instances[1].setIceState("failed"));
    expect(call.result.current.callState).toBe("connecting");
    expect(call.publishedKinds()).toEqual(["a", "a"]);

    call.receive(remote.offer(Date.now() + 2));
    await settle();
    const third = FakePeerConnection.instances[2];
    act(() => { third.setIceState("connected"); third.setConnectionState("connected"); });
    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.publishedKinds()).toEqual(["a", "a", "a"]);
    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_connected")).toHaveLength(1);
  });

  it("a failure after the caller's last start-over (MAX_RESTARTS) is final", async () => {
    const call = renderCall();
    const { pc: first } = await answered(call);
    act(() => first.setIceState("failed"));
    for (let i = 1; i <= MAX_RESTARTS; i++) {
      call.receive(remote.offer(Date.now() + i));
      await settle();
      if (i < MAX_RESTARTS) act(() => FakePeerConnection.instances[i].setIceState("failed"));
    }
    expect(call.result.current.callState).toBe("connecting");

    act(() => FakePeerConnection.instances[MAX_RESTARTS].setIceState("failed"));

    expect(call.result.current.callState).toBe("idle");
    act(() => { vi.advanceTimersByTime(5000); });
    expect(call.publishedKinds()).toEqual([...Array<string>(MAX_RESTARTS + 1).fill("a"), "h", null]);
  });

  it("hanging up while it waits ends the call, and the wait does nothing later", async () => {
    const call = renderCall();
    const { pc } = await answered(call);
    act(() => pc.setIceState("failed"));

    act(() => call.result.current.hangUp());
    act(() => { vi.advanceTimersByTime(RESTART_GRACE_MS); });

    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["a", "h", null]);
  });

  it("an offer while ICE already says connected, before the connection came up, is a restart too", async () => {
    const call = renderCall();
    const { pc: first } = await answered(call);
    // A headless caller answers our checks before it has our answer: ICE is up, DTLS is not.
    act(() => first.setIceState("connected"));
    expect(call.result.current.callState).toBe("connected");

    call.receive(remote.offer(Date.now() + 1));
    await settle();
    expect(first.close).toHaveBeenCalledOnce();
    expect(call.publishedKinds()).toEqual(["a", "a"]);

    const second = FakePeerConnection.instances[1];
    act(() => { second.setIceState("connected"); second.setConnectionState("connected"); });
    expect(call.result.current.callState).toBe("connected");
    expect(call.addCallEventMessage.mock.calls.filter(([type]) => type === "call_connected")).toHaveLength(1);
  });

  it("an offer is not a restart for a call we placed, nor for one whose connection came up: that one is the caller starting over", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    call.receive(remote.offer(Date.now() + 2));
    await settle();
    // Not answered on a new connection either: the contact started over, and their offer rings.
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(call.result.current.callState).toBe("incoming");
    expect(call.publishedKinds()).toEqual(["o", null]);

    const other = renderCall();
    const { pc: answeredPc } = await answered(other);
    act(() => { answeredPc.setIceState("connected"); answeredPc.setConnectionState("connected"); });
    other.receive(remote.offer(Date.now() + 3));
    await settle();
    // Not answered on a new connection: the call ends here with no hang-up, and the offer rings as a new call.
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(answeredPc.close).toHaveBeenCalledOnce();
    expect(other.result.current.callState).toBe("incoming");
    expect(other.publishedKinds()).toEqual(["a", null]);
  });
});

describe("hanging up while the camera or microphone prompt is still open", () => {
  it("stops the stream that arrives afterwards and publishes no offer", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });

    act(() => call.result.current.hangUp());
    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["h"]);

    const stream = devices.userMedia[0].grant();
    await settle();

    expect(stream.getTracks()).toHaveLength(2);
    expect(devices.liveTracks()).toEqual([]);
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.localStream).toBeNull();
    expect(call.result.current.isVideoOff).toBe(true);
    expect(call.publishedKinds()).toEqual(["h"]);
    expect(call.onError).not.toHaveBeenCalled();
    expect(call.fastPoll()).toBe(false);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(call.publishedKinds()).toEqual(["h", null]);
  });

  it("the peer hanging up meanwhile cancels the attempt the same way", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });

    call.receive(remote.hangUp(Date.now() + 1));
    expect(call.result.current.callState).toBe("idle");

    devices.userMedia[0].grant();
    await settle();

    expect(devices.liveTracks()).toEqual([]);
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.publishedKinds()).toEqual([null]);
    expect(call.result.current.callState).toBe("idle");
  });

  it("a prompt denied after the hang-up is not reported as an error", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    act(() => call.result.current.hangUp());

    devices.userMedia[0].deny(denied());
    await settle();

    expect(call.onError).not.toHaveBeenCalled();
    expect(call.result.current.callState).toBe("idle");
  });

  it("declining while the answer's microphone prompt is open stops that stream and sends no answer", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(false); });

    act(() => call.result.current.hangUp());
    devices.userMedia[0].grant();
    await settle();

    expect(devices.liveTracks()).toEqual([]);
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.publishedKinds()).toEqual(["h"]);
    expect(call.result.current.callState).toBe("idle");
  });

  it("the caller giving up while our answer waits for the microphone stops that stream and sends no answer", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(true); });

    call.receive(remote.hangUp(Date.now() + 1));
    devices.userMedia[0].grant();
    await settle();

    expect(devices.liveTracks()).toEqual([]);
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.publishedKinds()).toEqual([null]);
    expect(call.result.current.callState).toBe("idle");
  });

  it("hanging up while ICE is still gathering closes the connection and publishes no offer", async () => {
    FakePeerConnection.holdGathering = true;
    const call = renderCall();
    const { stream, pc } = await offered(call);
    expect(call.published).toEqual([]);

    act(() => call.result.current.hangUp());
    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks().every((t) => t.readyState === "ended")).toBe(true);

    act(() => pc.finishGathering());
    await settle();
    expect(call.publishedKinds()).toEqual(["h"]);
  });

  it("hanging up while the answer's ICE is still gathering publishes no answer", async () => {
    FakePeerConnection.holdGathering = true;
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(false); });
    devices.userMedia[0].grant();
    await settle();
    const pc = FakePeerConnection.instances[0];

    act(() => call.result.current.hangUp());
    // Gathering never finishing is capped at 10 s; the cap runs out after the hang-up.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    expect(pc.close).toHaveBeenCalledOnce();
    expect(call.publishedKinds()).toEqual(["h", null]);
    expect(call.result.current.callState).toBe("idle");
  });

  it("a camera turned on mid-call that arrives after the hang-up is stopped and not announced", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));

    act(() => { void call.result.current.toggleVideo(); });
    expect(devices.getUserMedia).toHaveBeenLastCalledWith({ video: true });
    act(() => call.result.current.hangUp());
    const camera = devices.userMedia[1].grant();
    await settle();

    expect(camera.getVideoTracks()[0].readyState).toBe("ended");
    expect(devices.liveTracks()).toEqual([]);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(call.result.current.localStream).toBeNull();
    expect(call.result.current.isVideoOff).toBe(true);
    // The call it was meant for is over: there is nothing to report.
    expect(call.onError).not.toHaveBeenCalled();
  });
});

describe("when the prompt is refused or there is no device", () => {
  it("a denied microphone reports the error, returns to idle and leaves nothing open", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    const error = denied();

    devices.userMedia[0].deny(error);
    await settle();

    expect(call.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.localStream).toBeNull();
    expect(FakePeerConnection.instances).toEqual([]);
    expect(call.published).toEqual([]);
    expect(call.fastPoll()).toBe(false);
    // The person is told why, for a while, and the chat's "call started" line is not left without an end.
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(call.result.current.mediaProblemOf).toBe("mic");
    expect(call.addCallEventMessage.mock.calls.map(([type]) => type)).toEqual(["call_started", "call_failed"]);
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS); });
    expect(call.result.current.mediaProblem).toBeNull();
  });

  it("a call refused again while the reason still shows shows it anew, for its whole time", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[0].deny(denied());
    await settle();
    const first = call.result.current.mediaProblemId;
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS - 2000); });

    act(() => { void call.result.current.startCall(false); });
    devices.userMedia[1].deny(denied());
    await settle();

    // A new notice (a screen reader hears it again), whose time starts over.
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(call.result.current.mediaProblemId).not.toBe(first);
    act(() => { vi.advanceTimersByTime(MEDIA_PROBLEM_SHOWN_MS - 1000); });
    expect(call.result.current.mediaProblem).toBe("denied");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(call.result.current.mediaProblem).toBeNull();
  });

  it("a microphone refused while answering tells the caller at once, instead of leaving it ringing", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => { void call.result.current.acceptCall(false); });

    devices.userMedia[0].deny(denied());
    await settle();

    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(FakePeerConnection.instances).toEqual([]);
    // A hang-up that says the call could not connect: the caller's chat says the same.
    expect(call.published.map((s) => s && JSON.parse(s))).toEqual([expect.objectContaining({ t: "h", r: "u" })]);
    expect(call.addCallEventMessage.mock.calls.map(([type]) => type)).toEqual(["call_received", "call_failed"]);
    expect(call.fastPoll()).toBe(false);
  });

  it("a camera refused when turned on mid-call says why, and the call goes on", async () => {
    const call = renderCall();
    const { pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));

    act(() => { void call.result.current.toggleVideo(); });
    devices.userMedia[1].deny(denied());
    await settle();

    expect(call.result.current.callState).toBe("connected");
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(call.result.current.mediaProblemOf).toBe("camera");
  });

  it("the note that the camera is off goes once the camera comes on in the call", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    devices.userMedia[0].deny(new DOMException("Requested device not found", "NotFoundError"));
    await settle();
    devices.userMedia[1].grant();
    await settle();
    const pc = FakePeerConnection.instances[0];
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    expect(call.result.current.mediaProblem).toBe("unavailable");

    // The camera plugged in (or the app holding it closed), well within the note's time: Camera turns it on.
    act(() => { void call.result.current.toggleVideo(); });
    devices.userMedia[2].grant();
    await settle();

    expect(call.result.current.isVideoOff).toBe(false);
    expect(call.result.current.mediaProblem).toBeNull();
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["SecurityError", "denied"],
    ["NotFoundError", "unavailable"],
    ["NotReadableError", "unavailable"],
    ["OverconstrainedError", "unavailable"],
    ["OperationError", null],
  ] as const)("reads %s as %s", (name, problem) => {
    expect(mediaProblem(new DOMException("", name))).toBe(problem);
  });

  it("no camera when answering with video answers as a voice call, and says the camera is off", async () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now(), true));
    act(() => { void call.result.current.acceptCall(true); });
    expect(devices.userMedia[0].constraints).toEqual({ audio: true, video: true });

    devices.userMedia[0].deny(new DOMException("Requested device not found", "NotFoundError"));
    await settle();
    expect(devices.userMedia[1].constraints).toEqual({ audio: true, video: false });
    const stream = devices.userMedia[1].grant();
    await settle();

    expect(call.result.current.callState).toBe("connecting");
    expect(call.result.current.localStream).toBe(stream);
    expect(call.result.current.isVideoOff).toBe(true);
    const answer = JSON.parse(call.published[0]!);
    expect(answer).toMatchObject({ t: "a", v: 0 });
    expect(answer.k).toBeUndefined();
    expect(call.result.current.mediaProblem).toBe("unavailable");
    expect(call.result.current.mediaProblemOf).toBe("camera");
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("a camera refused when placing a video call starts it as a voice call, and says the camera is off", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    expect(devices.userMedia[0].constraints).toEqual({ audio: true, video: true });

    devices.userMedia[0].deny(denied());
    await settle();
    expect(devices.userMedia[1].constraints).toEqual({ audio: true, video: false });
    devices.userMedia[1].grant();
    await settle();

    expect(call.result.current.callState).toBe("offering");
    expect(call.result.current.isVideoOff).toBe(true);
    const offer = JSON.parse(call.published[0]!);
    expect(offer).toMatchObject({ t: "o", v: 0 });
    expect(offer.k).toBeUndefined();
    // Still a video section the camera can be turned on in later.
    expect(FakePeerConnection.instances[0].getTransceivers().map((t) => t.receiver.track.kind)).toEqual(["audio", "video"]);
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(call.result.current.mediaProblemOf).toBe("camera");
    // Its "Video call started" line, written as the camera was asked for, is a voice one now.
    expect(call.addCallEventMessage.mock.calls).toEqual([["call_started", true], ["call_started", false]]);
    expect(call.onError).not.toHaveBeenCalled();
  });

  it("a video call that went on as a voice call has voice call lines, as the contact's chat does", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    devices.userMedia[0].deny(denied());
    await settle();
    devices.userMedia[1].grant();
    await settle();
    const pc = FakePeerConnection.instances[0];
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(3000); });
    act(() => call.result.current.hangUp());

    // The "Video call started" written as the camera was asked for is taken back for a voice one.
    const started = call.addCallEventMessage.mock.results[0].value;
    expect(call.removeCallEventMessage).toHaveBeenCalledExactlyOnceWith(started);
    expect(call.addCallEventMessage.mock.calls).toEqual([
      ["call_started", true],
      ["call_started", false],
      ["call_connected", false],
      ["call_ended", false, 3000],
    ]);
  });

  it("a video call whose microphone is refused too fails as before, and names the microphone", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    devices.userMedia[0].deny(denied());
    await settle();
    const error = denied();
    devices.userMedia[1].deny(error);
    await settle();

    expect(call.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(call.result.current.callState).toBe("idle");
    expect(call.published).toEqual([]);
    expect(lines(call)).toEqual(["call_started", "call_failed"]);
    expect(call.result.current.mediaProblem).toBe("denied");
    expect(call.result.current.mediaProblemOf).toBe("mic");
  });

  it("names the microphone and the camera when the browser says both are refused", async () => {
    const query = vi.fn(async ({ name }: { name: string }) => ({ state: name === "camera" ? "denied" : "prompt" }));
    const previous = Object.getOwnPropertyDescriptor(navigator, "permissions");
    Object.defineProperty(navigator, "permissions", { configurable: true, value: { query } });
    try {
      const call = renderCall();
      call.receive(remote.offer(Date.now(), true));
      act(() => { void call.result.current.acceptCall(true); });
      devices.userMedia[0].deny(denied());
      await settle();
      devices.userMedia[1].deny(denied());
      await settle();

      expect(call.result.current.callState).toBe("idle");
      expect(call.publishedKinds()).toEqual(["h"]);
      expect(query).toHaveBeenCalledWith({ name: "camera" });
      expect(call.result.current.mediaProblemOf).toBe("both");
    } finally {
      if (previous) Object.defineProperty(navigator, "permissions", previous);
      else delete (navigator as { permissions?: unknown }).permissions;
    }
  });

  it("a video call hung up while the camera is asked for asks nothing more", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(true); });
    act(() => call.result.current.hangUp());
    devices.userMedia[0].deny(denied());
    await settle();

    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.mediaProblem).toBeNull();
  });

  describe("where each device is asked alone (the Android app: one system dialog per request)", () => {
    const eachAlone = () => renderCall(undefined, undefined, { asksEachAlone: true });

    it("a microphone refused fails the video call without asking for it again, nor for the camera", async () => {
      const call = eachAlone();
      act(() => { void call.result.current.startCall(true); });
      expect(devices.userMedia[0].constraints).toEqual({ audio: true, video: false });
      const error = denied();
      devices.userMedia[0].deny(error);
      await settle();

      // Asked again, Android would show its dialog a second time, and a second "Don't allow" blocks it for good.
      expect(devices.getUserMedia).toHaveBeenCalledOnce();
      expect(call.onError).toHaveBeenCalledExactlyOnceWith(error);
      expect(call.result.current.callState).toBe("idle");
      expect(call.result.current.mediaProblem).toBe("denied");
      expect(call.result.current.mediaProblemOf).toBe("mic");
    });

    it("a camera refused starts the video call as a voice call, each device asked once", async () => {
      const call = eachAlone();
      act(() => { void call.result.current.startCall(true); });
      const stream = devices.userMedia[0].grant();
      await settle();
      expect(devices.userMedia[1].constraints).toEqual({ audio: false, video: true });
      devices.userMedia[1].deny(denied());
      await settle();

      expect(devices.getUserMedia).toHaveBeenCalledTimes(2);
      expect(call.result.current.callState).toBe("offering");
      expect(call.result.current.localStream).toBe(stream);
      expect(call.result.current.isVideoOff).toBe(true);
      expect(JSON.parse(call.published[0]!)).toMatchObject({ t: "o", v: 0 });
      expect(call.result.current.mediaProblemOf).toBe("camera");
    });

    it("both allowed: one stream with the microphone and the camera, a video call", async () => {
      const call = eachAlone();
      act(() => { void call.result.current.startCall(true); });
      const stream = devices.userMedia[0].grant();
      await settle();
      const camera = devices.userMedia[1].grant();
      await settle();

      expect(call.result.current.callState).toBe("offering");
      expect(call.result.current.localStream).toBe(stream);
      expect(stream.getVideoTracks()).toEqual(camera.getVideoTracks());
      expect(call.result.current.isVideoOff).toBe(false);
      expect(JSON.parse(call.published[0]!)).toMatchObject({ t: "o", v: 1, k: "c" });
      expect(call.result.current.mediaProblem).toBeNull();
    });

    it("a call hung up while the microphone is asked for asks for no camera, and keeps no microphone", async () => {
      const call = eachAlone();
      act(() => { void call.result.current.startCall(true); });
      act(() => call.result.current.hangUp());
      devices.userMedia[0].grant();
      await settle();

      expect(devices.getUserMedia).toHaveBeenCalledOnce();
      expect(devices.liveTracks()).toEqual([]);
      expect(call.result.current.callState).toBe("idle");
    });

    it("a call that ends while the camera is asked for lets the microphone go at once, and the camera once allowed", async () => {
      const call = eachAlone();
      call.receive(remote.offer(Date.now(), true));
      act(() => { void call.result.current.acceptCall(true); });
      devices.userMedia[0].grant();
      await settle();
      // The caller gives up while Android's camera dialog is still up: no call is left to hold the microphone for.
      call.receive(remote.hangUp(Date.now() + 1));
      await settle();

      expect(call.result.current.callState).toBe("idle");
      expect(devices.liveTracks()).toEqual([]);

      devices.userMedia[1].grant();
      await settle();
      expect(devices.liveTracks()).toEqual([]);
      expect(call.result.current.localStream).toBeNull();
    });
  });

  it("an answer the connection refuses reports the error and closes everything", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    const error = new DOMException("Failed to set remote answer", "OperationError");
    vi.spyOn(pc, "setRemoteDescription").mockRejectedValue(error);

    call.receive(remote.answer(Date.now() + 1));
    await settle();

    expect(call.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks()[0].readyState).toBe("ended");
    expect(call.result.current.callState).toBe("idle");
    // The chat says the call failed, and the contact who answered is told so (`r: "u"`), not left on "Connecting...".
    expect(lines(call)).toEqual(["call_started", "call_failed"]);
    expect(JSON.parse(call.published[call.published.length - 1]!)).toMatchObject({ t: "h", r: "u" });
    expect(call.result.current.noPath).toBe(false);
  });
});

describe("a second call while the first is still getting its microphone", () => {
  it("a second start is ignored: one prompt, one connection, one offer", async () => {
    const call = renderCall();
    act(() => {
      void call.result.current.startCall(false);
      void call.result.current.startCall(true);
    });

    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    devices.userMedia[0].grant();
    await settle();

    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(call.publishedKinds()).toEqual(["o"]);
  });

  it("calling again after hanging up on a pending call keeps only the new call's stream", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    act(() => call.result.current.hangUp());
    act(() => { void call.result.current.startCall(true); });
    expect(devices.userMedia).toHaveLength(2);

    const second = devices.userMedia[1].grant();
    await settle();
    const first = devices.userMedia[0].grant();
    await settle();

    expect(first.getTracks().every((t) => t.readyState === "ended")).toBe(true);
    expect(second.getTracks().every((t) => t.readyState === "live")).toBe(true);
    expect(call.result.current.localStream).toBe(second as unknown as MediaStream);
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(call.publishedKinds()).toEqual(["h", "o"]);
    expect(call.result.current.callState).toBe("offering");

    // The hang-up's delayed clear would wipe the new offer; placing the call cancelled it.
    act(() => { vi.advanceTimersByTime(5000); });
    expect(call.publishedKinds()).toEqual(["h", "o"]);
  });

  it("the old prompt failing after the new call started leaves the new call alone", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    act(() => call.result.current.hangUp());
    act(() => { void call.result.current.startCall(false); });

    devices.userMedia[0].deny(denied());
    await settle();

    expect(call.onError).not.toHaveBeenCalled();
    expect(call.result.current.callState).toBe("offering");
    devices.userMedia[1].grant();
    await settle();
    expect(call.publishedKinds()).toEqual(["h", "o"]);
  });
});

describe("a call ringing in another chat while one is on (End and answer)", () => {
  /** A call this chat placed, answered and connected for 3 s: its microphone, its connection. */
  async function onACall() {
    const call = renderCall();
    const { stream, pc } = await offered(call);
    call.receive(remote.answer(Date.now() + 1));
    await settle();
    act(() => pc.setIceState("connected"));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(call.result.current.callState).toBe("connected");
    return { call, stream, pc };
  }

  /** Another chat, its contact calling. */
  function ringing(video = false) {
    const call = renderCall();
    call.receive(remote.offer(Date.now(), video));
    expect(call.result.current.callState).toBe("incoming");
    return call;
  }

  it("answering ends the call that is on first, with its hang-up and its end line, then answers: one microphone", async () => {
    const { call: first, stream, pc } = await onACall();
    const second = ringing();
    expect(second.result.current.otherCallOn).toBe(true);
    expect(first.result.current.otherCallOn).toBe(false);

    act(() => { void second.result.current.acceptCall(false); });

    // The first call ended as its person's hang-up ends it: the contact is told, the chat keeps its line and length.
    expect(first.result.current.callState).toBe("idle");
    expect(first.publishedKinds()).toEqual(["o", "h"]);
    expect(first.addCallEventMessage).toHaveBeenCalledWith("call_ended", false, 3000);
    expect(pc.close).toHaveBeenCalledOnce();
    // Its microphone was let go before the second call asked for one.
    expect(stream.getTracks().every((t) => t.readyState === "ended")).toBe(true);
    expect(devices.userMedia).toHaveLength(2);

    expect(second.result.current.callState).toBe("answering");
    devices.userMedia[1].grant();
    await settle();
    expect(second.publishedKinds()).toEqual(["a"]);
    expect(second.result.current.callState).toBe("connecting");
    expect(second.result.current.otherCallOn).toBe(false);
    expect(first.result.current.otherCallOn).toBe(true);
  });

  it("declining leaves the call that is on going, and the caller hears it declined", async () => {
    const { call: first } = await onACall();
    const second = ringing();

    act(() => second.result.current.rejectCall());

    expect(second.publishedKinds()).toEqual(["h"]);
    expect(second.addCallEventMessage).toHaveBeenCalledWith("call_rejected", false);
    expect(first.result.current.callState).toBe("connected");
    expect(first.publishedKinds()).toEqual(["o"]);
    expect(devices.userMedia).toHaveLength(1);
  });

  it("the second caller giving up stops the ring and leaves the call that is on alone", async () => {
    const { call: first } = await onACall();
    const second = ringing(true);

    second.receive(remote.hangUp(Date.now() + 1));

    expect(second.result.current.callState).toBe("idle");
    expect(second.addCallEventMessage).toHaveBeenCalledWith("call_missed", true, undefined, expect.any(Number));
    expect(first.result.current.callState).toBe("connected");
    expect(first.publishedKinds()).toEqual(["o"]);
  });

  it("the call that is on ending by itself while the other rings brings back the plain Accept", async () => {
    const { call: first } = await onACall();
    const second = ringing();
    expect(second.result.current.otherCallOn).toBe(true);

    first.receive(remote.hangUp(Date.now() + 1));

    expect(first.result.current.callState).toBe("idle");
    expect(second.result.current.callState).toBe("incoming");
    expect(second.result.current.otherCallOn).toBe(false);
  });

  it("a call ringing out counts as on: answering another cancels it", async () => {
    const first = renderCall();
    await offered(first);
    const second = ringing();
    expect(second.result.current.otherCallOn).toBe(true);

    act(() => { void second.result.current.acceptCall(false); });

    expect(first.result.current.callState).toBe("idle");
    expect(first.publishedKinds()).toEqual(["o", "h"]);
    expect(first.addCallEventMessage).toHaveBeenCalledWith("call_cancelled", false);
  });

  it("two calls ringing with none on: answering one makes the other an End and answer", () => {
    const first = ringing();
    const second = ringing();
    expect(first.result.current.otherCallOn).toBe(false);
    expect(second.result.current.otherCallOn).toBe(false);

    act(() => { void first.result.current.acceptCall(false); });

    expect(second.result.current.callState).toBe("incoming");
    expect(second.result.current.otherCallOn).toBe(true);
  });

  it("no call is placed from another chat while one is on", async () => {
    await onACall();
    const other = renderCall();
    expect(other.result.current.otherCallOn).toBe(true);

    act(() => { void other.result.current.startCall(false); });

    expect(other.result.current.callState).toBe("idle");
    expect(devices.userMedia).toHaveLength(1);
    expect(other.addCallEventMessage).not.toHaveBeenCalled();
  });

  it("the same contact offering again during the call we placed is them starting over: ours ends with no hang-up, theirs rings", async () => {
    const { call, pc } = await onACall();

    call.receive(remote.offer(Date.now() + 1));

    expect(call.result.current.callState).toBe("incoming");
    expect(pc.close).toHaveBeenCalledOnce();
    // Our offer is cleared, and no hang-up is sent: it would end their new call there as declined.
    expect(call.publishedKinds()).toEqual(["o", null]);
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_ended", false, expect.any(Number));
    expect(call.addCallEventMessage).toHaveBeenCalledWith("call_received", false, undefined, expect.any(Number));
  });

  it("a chat that goes away with its call on no longer counts as on", async () => {
    const { call: first } = await onACall();
    const second = ringing();

    first.unmount();

    expect(second.result.current.otherCallOn).toBe(false);
  });
});

describe("unmounting", () => {
  it("closes the connection and stops the tracks of a call in progress", async () => {
    const call = renderCall();
    const { stream, pc } = await offered(call);

    call.unmount();

    expect(pc.close).toHaveBeenCalledOnce();
    expect(stream.getTracks().every((t) => t.readyState === "ended")).toBe(true);
  });

  it("cancels the hang-up's delayed clear", () => {
    const call = renderCall();
    call.receive(remote.offer(Date.now()));
    act(() => call.result.current.rejectCall());

    call.unmount();
    act(() => { vi.advanceTimersByTime(5000); });

    expect(call.publishedKinds()).toEqual(["h"]);
  });
});

describe("ringing out (RING_MS) counts from the offer, not from the microphone prompt", () => {
  it("a prompt left open past RING_MS rings nobody out: no hang-up, no unanswered line, no \"No answer\"", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });

    act(() => { vi.advanceTimersByTime(RING_MS + 1); });

    expect(call.published).toEqual([]);
    expect(lines(call)).toEqual(["call_started"]);
    expect(call.result.current.noAnswer).toBe(false);
    expect(call.result.current.callState).toBe("offering");

    // Allowed at last: the call goes out as any other.
    devices.userMedia[0].grant();
    await settle();
    expect(call.publishedKinds()).toEqual(["o"]);
    expect(call.result.current.callState).toBe("offering");
  });

  it("a prompt allowed after 30 s rings out RING_MS after the offer, not after the start", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    act(() => { vi.advanceTimersByTime(30_000); });
    devices.userMedia[0].grant();
    await settle();
    expect(call.publishedKinds()).toEqual(["o"]);

    act(() => { vi.advanceTimersByTime(RING_MS - 1); });
    expect(call.result.current.callState).toBe("offering");
    expect(call.result.current.noAnswer).toBe(false);
    expect(call.publishedKinds()).toEqual(["o"]);

    act(() => { vi.advanceTimersByTime(1); });
    expect(call.result.current.callState).toBe("idle");
    expect(call.result.current.noAnswer).toBe(true);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
    expect(lines(call)).toEqual(["call_started", "call_unanswered"]);
  });

  it("a call cancelled while the prompt is open ends as it always has, and never rings out later", async () => {
    const call = renderCall();
    act(() => { void call.result.current.startCall(false); });
    act(() => { vi.advanceTimersByTime(30_000); });

    act(() => call.result.current.hangUp());
    expect(call.result.current.callState).toBe("idle");
    expect(call.publishedKinds()).toEqual(["h"]);
    expect(lines(call)).toEqual(["call_started", "call_cancelled"]);

    devices.userMedia[0].grant();
    await settle();
    act(() => { vi.advanceTimersByTime(RING_MS * 2); });

    expect(call.publishedKinds()).toEqual(["h", null]);
    expect(lines(call)).toEqual(["call_started", "call_cancelled"]);
    expect(call.result.current.noAnswer).toBe(false);
    expect(devices.liveTracks()).toEqual([]);
  });

  it("Android's two dialogs (microphone, then camera) open past RING_MS ring nobody out; the offer then rings its whole minute", async () => {
    const call = renderCall(undefined, undefined, { asksEachAlone: true });
    act(() => { void call.result.current.startCall(true); });
    act(() => { vi.advanceTimersByTime(20_000); });
    devices.userMedia[0].grant();
    await settle();
    act(() => { vi.advanceTimersByTime(RING_MS); });

    expect(call.published).toEqual([]);
    expect(lines(call)).toEqual(["call_started"]);
    expect(call.result.current.noAnswer).toBe(false);

    devices.userMedia[1].grant();
    await settle();
    expect(JSON.parse(call.published[0]!)).toMatchObject({ t: "o", v: 1 });

    act(() => { vi.advanceTimersByTime(RING_MS - 1); });
    expect(call.result.current.callState).toBe("offering");
    act(() => { vi.advanceTimersByTime(1); });
    expect(call.result.current.noAnswer).toBe(true);
    expect(call.publishedKinds()).toEqual(["o", "h"]);
  });
});

