import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallOverlay } from "../../components/CallOverlay";
import { FakeMediaStream, FakeTrack } from "../../../../../packages/react/test/fakes";
import { renderApp } from "../render";

// covers: calls.video, calls.linux-native

/**
 * The call window's <video>s and <audio> give their streams back as they leave the page: the call ends, or the camera
 * is turned off. Kept, WebKitGTK held each player for as long as the page lived: on the Linux Desktop every video
 * call left two GStreamer threads and nine sockets in the web process, never let go.
 */

const stream = (...kinds: ("audio" | "video")[]) => new FakeMediaStream(kinds.map((kind) => new FakeTrack(kind))) as unknown as MediaStream;

function call(props: Partial<React.ComponentProps<typeof CallOverlay>> = {}) {
  const local = stream("audio", "video");
  const remote = stream("audio", "video");
  const view = (more: Partial<React.ComponentProps<typeof CallOverlay>> = {}) => (
    <CallOverlay
      callState="connected"
      localStream={local}
      remoteStream={remote}
      isMuted={false}
      isVideoOff={false}
      remoteHasVideo
      callStartedAt={Date.now()}
      peerName="Ana"
      onHangUp={vi.fn()}
      onToggleMute={vi.fn()}
      onToggleVideo={vi.fn()}
      {...props}
      {...more}
    />
  );
  const { rerender, unmount } = renderApp(view());
  return { update: (more: Partial<React.ComponentProps<typeof CallOverlay>>) => rerender(view(more)), unmount };
}

const element = (testid: string) => screen.getByTestId(testid) as HTMLMediaElement;
const selfVideo = () => screen.getByTestId("call-self-view").querySelector("video")!;

describe("the call window's media elements", () => {
  // happy-dom's srcObject takes its own MediaStream only: each element keeps what it is given.
  const kept = new WeakMap<HTMLMediaElement, MediaProvider | null>();
  const own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  beforeEach(() => {
    vi.stubGlobal("MediaStream", class { constructor(readonly tracks: MediaStreamTrack[]) {} });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get(this: HTMLMediaElement) { return kept.get(this) ?? null; },
      set(this: HTMLMediaElement, value: MediaProvider | null) { kept.set(this, value); },
    });
  });
  afterEach(() => {
    if (own) Object.defineProperty(HTMLMediaElement.prototype, "srcObject", own);
    vi.unstubAllGlobals();
  });

  it("give their streams back when the call ends", () => {
    const remote = stream("audio", "video");
    const { unmount } = call({ remoteStream: remote });
    const [remoteVideo, remoteAudio, self] = [element("remote-video"), element("remote-audio"), selfVideo()];
    expect(remoteVideo.srcObject).toBe(remote);
    expect(remoteAudio.srcObject).toBe(remote);
    expect(self.srcObject).not.toBeNull();

    unmount();
    expect(remoteVideo.srcObject).toBeNull();
    expect(remoteAudio.srcObject).toBeNull();
    expect(self.srcObject).toBeNull();
  });

  it("the self view gives its stream back when the camera is turned off, and the contact's picture plays on", () => {
    const remote = stream("audio", "video");
    const { update } = call({ remoteStream: remote });
    const self = selfVideo();
    expect(self.srcObject).not.toBeNull();

    update({ remoteStream: remote, isVideoOff: true });
    expect(screen.queryByTestId("call-self-view")).toBeNull();
    expect(self.srcObject).toBeNull();
    expect(element("remote-video").srcObject).toBe(remote);
    expect(element("remote-audio").srcObject).toBe(remote);
  });

  it("keep their streams while the call goes on", () => {
    const remote = stream("audio", "video");
    const { update } = call({ remoteStream: remote });
    const self = selfVideo();
    const before = self.srcObject;

    update({ remoteStream: remote, isMuted: true });
    update({ remoteStream: remote, isMuted: false });
    expect(element("remote-video").srcObject).toBe(remote);
    expect(element("remote-audio").srcObject).toBe(remote);
    expect(selfVideo()).toBe(self);
    expect(self.srcObject).toBe(before);
  });
});
