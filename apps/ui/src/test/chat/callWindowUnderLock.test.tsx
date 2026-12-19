import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallOverlay } from "../../components/CallOverlay";
import { FakeMediaStream, FakeTrack } from "../../../../../packages/react/test/fakes";
import { renderApp } from "../render";

// covers: calls.lock

const lock = vi.hoisted(() => ({ on: false }));
vi.mock("../../contexts/LockScreenContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../contexts/LockScreenContext")>()),
  useIsLocked: () => lock.on,
}));

/**
 * The call window under the lock screen (Lock Now mid-call, here or in another tab): nobody sees it, the lock screen
 * shows the call. Its pictures drew 20 frames a second each under it, and its clock changed every second, for nobody.
 */

const stream = (...kinds: ("audio" | "video")[]) => new FakeMediaStream(kinds.map((kind) => new FakeTrack(kind))) as unknown as MediaStream;

function call(props: Partial<React.ComponentProps<typeof CallOverlay>> = {}) {
  const view = () => (
    <CallOverlay
      callState="connected"
      localStream={stream("audio", "video")}
      remoteStream={stream("audio", "video")}
      isMuted={false}
      isVideoOff={false}
      remoteHasVideo
      callStartedAt={Date.now()}
      peerName="Ana"
      onHangUp={vi.fn()}
      onToggleMute={vi.fn()}
      onToggleVideo={vi.fn()}
      {...props}
    />
  );
  const { rerender } = renderApp(view());
  return { relock: (on: boolean) => { lock.on = on; rerender(view()); } };
}

const source = (testid: string) => (screen.getByTestId(testid) as HTMLMediaElement).srcObject;
const selfVideo = () => screen.getByTestId("call-self-view").querySelector("video")!.srcObject;

describe("the call window under the lock screen", () => {
  // happy-dom's srcObject takes its own MediaStream only: each element keeps what it is given.
  const kept = new WeakMap<HTMLMediaElement, MediaProvider | null>();
  const own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("MediaStream", class { constructor(readonly tracks: MediaStreamTrack[]) {} });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get(this: HTMLMediaElement) { return kept.get(this) ?? null; },
      set(this: HTMLMediaElement, value: MediaProvider | null) { kept.set(this, value); },
    });
  });
  afterEach(() => {
    if (own) Object.defineProperty(HTMLMediaElement.prototype, "srcObject", own);
    lock.on = false;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("draws neither picture while locked, keeps the contact's voice, and has both pictures back at the unlock", () => {
    const remote = stream("audio", "video");
    const { relock } = call({ remoteStream: remote });
    expect(source("remote-video")).toBe(remote);
    expect(selfVideo()).not.toBeNull();

    relock(true);
    expect(source("remote-video")).toBeNull();
    expect(selfVideo()).toBeNull();
    // The sound is the <audio>'s.
    expect(source("remote-audio")).toBe(remote);

    relock(false);
    expect(source("remote-video")).toBe(remote);
    expect(selfVideo()).not.toBeNull();
  });

  it("stops its clock while locked, and reads the call's time again as soon as it is unlocked", () => {
    const { relock } = call({ callStartedAt: Date.now() });
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.getByTestId("call-status")).toHaveTextContent("00:05");

    relock(true);
    const watch = new MutationObserver(() => {});
    watch.observe(screen.getByTestId("call-status"), { subtree: true, characterData: true, childList: true });
    act(() => { vi.advanceTimersByTime(60_000); });
    const changes = watch.takeRecords();
    watch.disconnect();
    expect(changes).toEqual([]);

    relock(false);
    expect(screen.getByTestId("call-status")).toHaveTextContent("01:05");
  });
});
