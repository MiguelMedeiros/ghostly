// covers: calls.lock
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupCallView, type GroupCallParticipant, type GroupCallState } from "../../components/GroupCallView";
import { FakeTrack } from "../../../../../packages/react/test/fakes";
import { renderApp } from "../render";

const lock = vi.hoisted(() => ({ on: false }));
vi.mock("../../contexts/LockScreenContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../contexts/LockScreenContext")>()),
  useIsLocked: () => lock.on,
}));

/**
 * The group call window under the lock screen (the app locked mid-call, on a phone as it goes out of sight): nobody
 * sees it, the lock screen shows the call. Each camera and shared screen in it went on drawing under it, as the 1:1
 * call window's pictures did before (CallOverlay).
 */

const video = () => new FakeTrack("video") as unknown as MediaStreamTrack;

function person(identity: string, over: Partial<GroupCallParticipant> = {}): GroupCallParticipant {
  return { identity, name: identity, mic: true, camera: false, screen: false, speaking: false, tracks: {}, ...over };
}

function call(state: GroupCallState) {
  const view = () => (
    <GroupCallView call={state} groupName="Community" onToggleMic={vi.fn()} onToggleCamera={vi.fn()} onToggleScreen={vi.fn()} onLeave={vi.fn()} />
  );
  const { rerender } = renderApp(view());
  return { relock: (on: boolean) => { lock.on = on; rerender(view()); } };
}

const pictures = () => Array.from(document.querySelectorAll<HTMLVideoElement>("[data-testid=group-call-tile] video"), (v) => v.srcObject);

describe("the group call window under the lock screen", () => {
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
    lock.on = false;
    vi.unstubAllGlobals();
    localStorage.removeItem("ghostly_group_call_mini");
  });

  it("draws no camera or shared screen while locked, keeps everyone's voice, and has the pictures back at the unlock", () => {
    const voice = new FakeTrack("audio") as unknown as MediaStreamTrack;
    const { relock } = call({
      local: person("me", { camera: true, tracks: { camera: video() } }),
      participants: [
        person("ana", { camera: true, tracks: { camera: video(), audio: voice } }),
        person("bo", { screen: true, tracks: { screen: video() } }),
      ],
      activeSpeaker: null,
    });
    expect(pictures().length).toBeGreaterThanOrEqual(3);
    expect(pictures().every(Boolean)).toBe(true);

    relock(true);
    expect(pictures().every((picture) => picture === null)).toBe(true);
    // The sound is the <audio>'s.
    expect(screen.getAllByTestId("group-call-audio").some((audio) => (audio as HTMLAudioElement).srcObject !== null)).toBe(true);

    relock(false);
    expect(pictures().every(Boolean)).toBe(true);
  });
});
