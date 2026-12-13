// covers: calls.decline
import "fake-indexeddb/auto";
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RING_MS } from "@ghostly/react";
import { installWebRTCFakes, remote, type FakeMediaDevices } from "../../../../../packages/react/test/fakes";
import { Chat } from "../../pages/Chat";
import { saveSession } from "../../lib/storage";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/** The real hook, as the chat page gets it: the test places the call with it, the contact's signals come through the engine. */
const hook = vi.hoisted(() => ({ webrtc: null as null | { startCall: (video: boolean) => Promise<void>; callState: string; noAnswer: boolean } }));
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
const save = () => saveSession({ id: "chat-back", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
const spoken = () => screen.getByTestId("call-end-spoken");
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const signal = async (value: string) => {
  act(() => fakeEngine.emit({ kind: "call-signal", linkId: "link-1", signal: value }));
  await flush();
};

let devices: FakeMediaDevices;
let uninstall: () => void;

/**
 * Our call rang out ("No answer", NO_ANSWER_SHOWN_MS) and the contact called back within those seconds. Their call
 * stopping before it was answered went unsaid: the chat took its end for ours, which "No answer" already says.
 */
describe("the contact's call back while No answer shows", () => {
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

  it("is said as missed when it stops ringing, and No answer goes as it rings", async () => {
    renderApp(<Chat sessionId="chat-back" visible onCallChange={() => {}} callLayer={null} />);
    await flush();
    act(() => { void hook.webrtc!.startCall(false); });
    devices.userMedia[0].grant();
    await flush();
    expect(hook.webrtc!.callState).toBe("offering");

    await act(async () => { vi.advanceTimersByTime(RING_MS); });
    await flush();
    expect(hook.webrtc!.callState).toBe("idle");
    expect(hook.webrtc!.noAnswer).toBe(true);
    // "No answer" says it (role status): not said twice.
    expect(spoken()).toHaveTextContent("");

    await act(async () => { vi.advanceTimersByTime(2000); });
    await signal(remote.offer(Date.now()));
    expect(hook.webrtc!.callState).toBe("incoming");

    await act(async () => { vi.advanceTimersByTime(1000); });
    await signal(remote.hangUp(Date.now()));
    expect(hook.webrtc!.callState).toBe("idle");
    expect(spoken()).toHaveTextContent("Missed audio call");
  });
});
