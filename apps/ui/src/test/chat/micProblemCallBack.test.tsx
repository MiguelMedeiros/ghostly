// covers: calls.decline
import "fake-indexeddb/auto";
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWebRTCFakes, remote, type FakeMediaDevices } from "../../../../../packages/react/test/fakes";
import { Chat } from "../../pages/Chat";
import { saveSession } from "../../lib/storage";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/** The real hook, as the chat page gets it: the test answers with it, the contact's signals come through the engine. */
const hook = vi.hoisted(() => ({ webrtc: null as null | { acceptCall: (video: boolean) => Promise<void>; callState: string; mediaProblem: string | null } }));
vi.mock("../../hooks/useWebRTC", async () => {
  const real = await vi.importActual<typeof import("../../hooks/useWebRTC")>("../../hooks/useWebRTC");
  return {
    useWebRTC: (options: Parameters<typeof real.useWebRTC>[0]) => {
      const webrtc = real.useWebRTC(options);
      hook.webrtc = webrtc;
      return webrtc;
    },
  };
});

const PEER = "peer".padEnd(52, "p");
const save = () => saveSession({ id: "chat-mic", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
const spoken = () => screen.getByTestId("call-end-spoken");
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const signal = async (value: string) => {
  act(() => fakeEngine.emit({ kind: "call-signal", linkId: "link-1", signal: value }));
  await flush();
};

let devices: FakeMediaDevices;
let uninstall: () => void;

/**
 * The contact's call, answered with the microphone refused, failed ("Microphone blocked", MEDIA_PROBLEM_SHOWN_MS), and
 * the contact called back within those seconds. Their call stopping before it was answered went unsaid: the chat took
 * its end for the failed one, which the microphone's notice already says.
 */
describe("the contact's call back while the microphone's notice shows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ({ devices, uninstall } = installWebRTCFakes());
    localStorage.clear();
    save();
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER })] });
  });
  afterEach(() => {
    uninstall();
    vi.useRealTimers();
  });

  it("is said as missed when it stops ringing", async () => {
    renderApp(<Chat sessionId="chat-mic" visible onCallChange={() => {}} callLayer={null} />);
    await flush();
    await signal(remote.offer(Date.now()));
    expect(hook.webrtc!.callState).toBe("incoming");
    act(() => { void hook.webrtc!.acceptCall(false); });
    devices.userMedia[0].deny(new DOMException("Permission denied", "NotAllowedError"));
    await flush();
    expect(hook.webrtc!.callState).toBe("idle");
    expect(hook.webrtc!.mediaProblem).toBe("denied");

    await act(async () => { vi.advanceTimersByTime(2000); });
    await signal(remote.offer(Date.now()));
    expect(hook.webrtc!.callState).toBe("incoming");

    await act(async () => { vi.advanceTimersByTime(1000); });
    await signal(remote.hangUp(Date.now()));
    expect(hook.webrtc!.callState).toBe("idle");
    expect(spoken()).toHaveTextContent("Missed audio call");
  });
});
