// covers: calls.group.room, calls.group.screen, calls.group.moderation
import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endOtherCalls } from "@ghostly/react";
import type { GroupView } from "@ghostly/browser/shared/types";
import { GroupCallButton } from "../../components/GroupCallButton";
import type { LivekitModule } from "../../hooks/useGroupCall";
import type { GroupCallPass } from "../../lib/groupCallPass";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";
import { FakeTrack } from "../../../../../packages/react/test/fakes";

// covers: calls.group

/**
 * What went wrong with your microphone or screen in a group call is said in its window: Join call (GroupCallButton)
 * hands `useGroupCall`'s error to the window, so a refused microphone or a blocked screen share has its line there.
 * When the admin takes the screen or the microphone away while its picker or prompt is still open, the room refuses
 * the track (LiveKit's PublishTrackError, 403): the line says the admin turned it off, as the button does.
 * The real GroupCallButton and useGroupCall, on a fake LiveKit room (no WebRTC in the test DOM).
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y");
const SFU = "https://sfu.ghostly.test";
const community = () =>
  ({ ...groupView({ profile: "community", status: "active", epoch: 1, name: "Club", members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }] }), call: { sfu: SFU } }) as GroupView;
const pass = (): GroupCallPass => ({ url: "wss://sfu.ghostly.test", token: "pass-1", room: "g_group-1", identity: ME, expiresIn: 600 });

const Source = { Microphone: "microphone", Camera: "camera", ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" } as const;
type SourceName = (typeof Source)[keyof typeof Source];
const Proto: Record<SourceName, number> = { camera: 1, microphone: 2, screen_share: 3, screen_share_audio: 4 };

/** livekit-client's PublishTrackError, as `LocalParticipant.publishTrack` throws it when `hasPermissionsToPublish` is false. */
class PublishTrackError extends Error {
  readonly name = "PublishTrackError";
  constructor(message: string, readonly status: number) { super(message); }
}

class Pub {
  isMuted = false;
  isEncrypted = true;
  constructor(readonly source: SourceName, public track: { mediaStreamTrack: MediaStreamTrack; stop: () => void; sender?: Record<string, unknown> } | undefined) {}
  get isDesired() { return true; }
  get isSubscribed() { return !!this.track; }
  setSubscribed() {}
}

class FakeRemote {
  isSpeaking = false;
  permissions?: { canPublish: boolean; canPublishSources: number[] };
  readonly trackPublications = new Map<string, Pub>();
  constructor(readonly identity: string, readonly name?: string) {}
  getTrackPublication(s: SourceName) { return [...this.trackPublications.values()].find((p) => p.source === s); }
  get isMicrophoneEnabled() { const p = this.getTrackPublication(Source.Microphone); return !!p && !p.isMuted; }
  get isCameraEnabled() { const p = this.getTrackPublication(Source.Camera); return !!p && !p.isMuted; }
  get isScreenShareEnabled() { const p = this.getTrackPublication(Source.ScreenShare); return !!p && !p.isMuted; }
}

class FakeLocal extends FakeRemote {
  permissions = { canPublish: true, canPublishSources: [] as number[] };
  constructor(private readonly room: FakeRoom) { super(ME, "Me"); }
  get isE2EEEnabled() { return this.room.isE2EEEnabled; }
  /** LiveKit's `hasPermissionsToPublish`. */
  private allowed(source: SourceName) {
    const { canPublish, canPublishSources } = this.permissions;
    return canPublish && (canPublishSources.length === 0 || canPublishSources.includes(Proto[source]));
  }
  private add(source: SourceName, track: MediaStreamTrack) {
    const pub = new Pub(source, { mediaStreamTrack: track, stop: () => track.stop(), sender: {} });
    this.trackPublications.set(`${source}-${track.id}`, pub);
    this.room.emit("LocalTrackPublished", pub);
    return pub;
  }
  /** As LiveKit's setTrackEnabled: no publication yet -> the mic prompt (`micGate`) -> publish (the permission check). */
  readonly setMicrophoneEnabled = vi.fn(async (on: boolean) => {
    let pub = this.getTrackPublication(Source.Microphone);
    if (on && !pub) {
      if (FakeRoom.micGate) await FakeRoom.micGate;
      const track = new FakeTrack("audio") as unknown as MediaStreamTrack;
      if (!this.allowed(Source.Microphone)) { track.stop(); throw new PublishTrackError("failed to publish track, insufficient permissions", 403); }
      pub = this.add(Source.Microphone, track);
    }
    if (pub) pub.isMuted = !on;
    this.room.emit(on ? "TrackUnmuted" : "TrackMuted");
  });
  readonly setCameraEnabled = vi.fn(async () => {});
  readonly publishTrack = vi.fn(async (track: MediaStreamTrack, options: { source: SourceName }) => {
    if (!this.allowed(options.source)) throw new PublishTrackError("failed to publish track, insufficient permissions", 403);
    return this.add(options.source, track);
  });
  readonly unpublishTrack = vi.fn(async (track: MediaStreamTrack, stop?: boolean) => {
    for (const [key, pub] of this.trackPublications) {
      if (pub.track?.mediaStreamTrack !== track) continue;
      this.trackPublications.delete(key);
      if (stop) track.stop();
      this.room.emit("LocalTrackUnpublished", pub);
      return pub;
    }
    return undefined;
  });
}

class FakeRoom {
  static rooms: FakeRoom[] = [];
  static others: string[] = [];
  static micGate: Promise<void> | null = null;
  readonly remoteParticipants = new Map<string, FakeRemote>(FakeRoom.others.map((id) => [id, new FakeRemote(id, id)]));
  activeSpeakers: FakeRemote[] = [];
  readonly localParticipant = new FakeLocal(this);
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  isE2EEEnabled = false;
  get hasE2EESetup() { return !!this.options.encryption; }
  readonly connect = vi.fn(async (_url: string, _token: string, _options?: unknown) => {});
  readonly disconnect = vi.fn(async () => this.emit("disconnected"));
  readonly setE2EEEnabled = vi.fn(async (on: boolean) => { this.isE2EEEnabled = on; });
  constructor(readonly options: { encryption?: unknown } = {}) { FakeRoom.rooms.push(this); }
  on(event: string, listener: (...args: unknown[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }
  off(event: string, listener: (...args: unknown[]) => void) { this.listeners.get(event)?.delete(listener); return this; }
  emit(event: string, ...args: unknown[]) { for (const l of [...(this.listeners.get(event) ?? [])]) l(...args); }
  /** The node's UpdateParticipant (the admin's moderation): `p` may publish only `sources` from now on. */
  permit(p: FakeRemote, sources: number[]) {
    const before = p.permissions;
    p.permissions = { canPublish: true, canPublishSources: sources };
    for (const pub of p.trackPublications.values()) if (!sources.includes(Proto[pub.source])) pub.isMuted = true;
    this.emit("ParticipantPermissionsChanged", before, p);
  }
}
const RoomEvent = new Proxy({}, { get: (_, name) => (name === "Disconnected" ? "disconnected" : String(name)) });
class KeyProvider { async setEpochKey() {} dispose() {} }
const loadLivekit = async () => ({
  Room: FakeRoom, RoomEvent, Track: { Source }, GroupCallKeyProvider: KeyProvider, isE2EESupported: () => true, e2eeWorker: () => ({ terminate() {} }),
}) as unknown as LivekitModule;

/** The screen picker, open until the test answers it (a stream, or a refusal). */
let picker: { resolve: (s: MediaStream) => void; reject: (e: unknown) => void } | null = null;
function mediaDevices() {
  const getDisplayMedia = vi.fn(() => new Promise<MediaStream>((resolve, reject) => { picker = { resolve, reject }; }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getDisplayMedia, enumerateDevices: async () => [], addEventListener: () => {}, removeEventListener: () => {}, getSupportedConstraints: () => ({}),
  } });
}
const refusal = (name: string, message: string) => Object.assign(new Error(message), { name });
const settle = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

afterEach(() => {
  FakeRoom.rooms = [];
  FakeRoom.others = [];
  FakeRoom.micGate = null;
  picker = null;
  endOtherCalls(Symbol("none"));
  Reflect.deleteProperty(navigator, "mediaDevices");
});

async function joinCall() {
  fakeEngine.on("groupCallToken", () => pass());
  const group = community();
  fakeEngine.update({ groups: [group] });
  const rendered = renderApp(<GroupCallButton group={group} loadLivekit={loadLivekit} />);
  await rendered.user.click(screen.getByTestId("group-call-join"));
  await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
  await settle(50);
  expect(screen.getByTestId("group-call")).toBeInTheDocument();
  return { ...rendered, room: FakeRoom.rooms[0] };
}

const errorLine = () => screen.queryByTestId("group-call-error");

describe("Group call window: the call's error is said", () => {
  it("a microphone the browser refuses at the join: the window says so, as an alert", async () => {
    mediaDevices();
    FakeRoom.micGate = Promise.reject(refusal("NotAllowedError", "Permission denied"));
    FakeRoom.micGate.catch(() => {});
    const { room } = await joinCall();
    await waitFor(() => expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalled());
    await waitFor(() => expect(errorLine()).toBeInTheDocument());
    expect(errorLine()).toHaveAttribute("role", "alert");
    expect(errorLine()).toHaveAttribute("data-action", "mic");
    expect(errorLine()).toHaveTextContent("No access to the mic");
    expect(errorLine()).toHaveTextContent("Allow access in your browser or system settings.");
    expect(screen.getAllByRole("alert")).toContain(errorLine());
  });

  it("a screen share the system blocks: the window says so", async () => {
    mediaDevices();
    const { user } = await joinCall();
    await user.click(screen.getByTestId("group-call-screen"));
    await waitFor(() => expect(picker).not.toBeNull());
    await act(async () => { picker!.reject(refusal("NotAllowedError", "Permission denied by system")); await new Promise((r) => setTimeout(r, 20)); });
    await waitFor(() => expect(errorLine()).toBeInTheDocument());
    expect(errorLine()).toHaveAttribute("role", "alert");
    expect(errorLine()).toHaveAttribute("data-action", "screen");
    expect(errorLine()).toHaveTextContent("Screen sharing is blocked");
  });

  it("the admin takes the screen away while its picker is open: the line says the admin turned it off", async () => {
    mediaDevices();
    const { user, room } = await joinCall();
    await user.click(screen.getByTestId("group-call-screen"));
    await waitFor(() => expect(picker).not.toBeNull());
    act(() => room.permit(room.localParticipant, [Proto.camera, Proto.microphone]));
    await settle(20);
    const shared = new FakeTrack("video") as unknown as MediaStreamTrack;
    await act(async () => { picker!.resolve({ getVideoTracks: () => [shared], getAudioTracks: () => [] } as unknown as MediaStream); await new Promise((r) => setTimeout(r, 50)); });
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(errorLine()).toBeInTheDocument());
    expect(errorLine()).toHaveAttribute("data-action", "screen");
    expect(errorLine()).toHaveTextContent("Turned off by the admin");
    expect(errorLine()).not.toHaveTextContent(/Could not share|insufficient/);
  });

  it("the admin mutes you while your microphone's prompt is open: the line says the admin did", async () => {
    mediaDevices();
    // Nine in the room: the join comes in muted, so Unmute opens the prompt.
    FakeRoom.others = Array.from({ length: 8 }, (_, i) => `other${i}`.padEnd(52, "x"));
    const { user, room } = await joinCall();
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    let open!: () => void;
    FakeRoom.micGate = new Promise<void>((r) => { open = r; });
    await user.click(screen.getByTestId("group-call-mic"));
    act(() => room.permit(room.localParticipant, [Proto.camera, Proto.screen_share, Proto.screen_share_audio]));
    await settle(20);
    await act(async () => { open(); await new Promise((r) => setTimeout(r, 50)); });
    await waitFor(() => expect(errorLine()).toBeInTheDocument());
    expect(errorLine()).toHaveAttribute("data-action", "mic");
    expect(errorLine()).toHaveTextContent("Muted by the admin");
    expect(errorLine()).not.toHaveTextContent(/insufficient|failed/);
  });
});
