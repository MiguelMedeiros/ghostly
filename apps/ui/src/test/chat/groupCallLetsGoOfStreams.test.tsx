// covers: calls.group.room, calls.group.screen, calls.linux-native
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupCallView, type GroupCallParticipant, type GroupCallState } from "../../components/GroupCallView";
import { FakeTrack } from "../../../../../packages/react/test/fakes";
import { renderApp } from "../render";

/**
 * The group call's <video>s (one per camera or shared screen) and <audio>s (one per voice, one per shared screen's
 * sound) give their streams back as they leave the page: someone leaves, turns the camera off or stops sharing, or the
 * call ends. Kept, WebKitGTK held each player for as long as the page lived: on the Linux Desktop two GStreamer threads
 * and nine sockets each, up to two players per person, piling up with every join and leave.
 */

const track = (kind: "audio" | "video") => new FakeTrack(kind) as unknown as MediaStreamTrack;

function person(identity: string, over: Partial<GroupCallParticipant> = {}): GroupCallParticipant {
  return { identity, name: identity[0].toUpperCase() + identity.slice(1), mic: true, camera: false, screen: false, speaking: false, tracks: {}, ...over };
}

/** Someone on camera with their voice, maybe sharing a screen with its sound. */
function onCamera(identity: string, sharing = false): GroupCallParticipant {
  return person(identity, {
    camera: true, screen: sharing, screenSound: sharing,
    tracks: { audio: track("audio"), camera: track("video"), ...(sharing ? { screen: track("video"), screenAudio: track("audio") } : {}) },
  });
}

function view(call: GroupCallState) {
  const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
  const draw = (next: GroupCallState) => <GroupCallView call={next} groupName="Community" canShareScreen {...handlers} />;
  const { rerender, unmount } = renderApp(draw(call));
  return { update: (next: GroupCallState) => rerender(draw(next)), unmount };
}

const call = (participants: GroupCallParticipant[], local = person("me")): GroupCallState => ({ local, participants, activeSpeaker: null });

/** The <video> on someone's tile: their camera's, or their shared screen's. */
const videoOf = (identity: string, kind: "face" | "screen" = "face") =>
  screen.getAllByTestId("group-call-tile").find((t) => t.dataset.identity === identity && t.dataset.kind === kind)!.querySelector("video")!;
/** The track an element plays (the stand-in MediaStream below keeps its tracks). */
const playing = (element: HTMLMediaElement) => (element.srcObject as unknown as { tracks: MediaStreamTrack[] } | null)?.tracks[0] ?? null;
const voices = () => screen.getAllByTestId("group-call-audio") as HTMLAudioElement[];
const voiceOf = (p: GroupCallParticipant) => voices().find((a) => playing(a) === p.tracks.audio)!;

describe("the group call's media elements", () => {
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
    localStorage.removeItem("ghostly_group_call_mini");
  });

  it("someone who leaves takes their picture's and voice's streams back, and the one who stays plays on", () => {
    const ana = onCamera("ana");
    const bo = onCamera("bo");
    const { update } = view(call([ana, bo]));
    const [anaVideo, anaVoice, boVideo, boVoice] = [videoOf("ana"), voiceOf(ana), videoOf("bo"), voiceOf(bo)];
    const [boPicture, boSound] = [boVideo.srcObject, boVoice.srcObject];
    expect(playing(anaVideo)).toBe(ana.tracks.camera);
    expect(playing(anaVoice)).toBe(ana.tracks.audio);
    expect(playing(boVideo)).toBe(bo.tracks.camera);

    update(call([bo]));
    expect(anaVideo.isConnected).toBe(false);
    expect(anaVideo.srcObject).toBeNull();
    expect(anaVoice.srcObject).toBeNull();
    expect(videoOf("bo")).toBe(boVideo);
    expect(boVideo.srcObject).toBe(boPicture);
    expect(voices()).toHaveLength(1);
    expect(voices()[0]).toBe(boVoice);
    expect(boVoice.srcObject).toBe(boSound);
  });

  it("a camera turned off gives its picture back, and the voice plays on", () => {
    const ana = onCamera("ana");
    const { update } = view(call([ana, onCamera("bo")]));
    const [anaVideo, anaVoice] = [videoOf("ana"), voiceOf(ana)];
    const sound = anaVoice.srcObject;

    update(call([{ ...ana, camera: false, tracks: { audio: ana.tracks.audio } }, onCamera("bo")]));
    expect(anaVideo.isConnected).toBe(false);
    expect(anaVideo.srcObject).toBeNull();
    expect(voiceOf(ana)).toBe(anaVoice);
    expect(anaVoice.srcObject).toBe(sound);
  });

  it("a shared screen that stops gives its picture and its sound back, and the camera beside it plays on", () => {
    const ana = onCamera("ana", true);
    const { update } = view(call([ana, onCamera("bo")]));
    const shared = videoOf("ana", "screen");
    const screenSound = screen.getByTestId("group-call-screen-audio") as HTMLAudioElement;
    expect(playing(shared)).toBe(ana.tracks.screen);
    expect(playing(screenSound)).toBe(ana.tracks.screenAudio);
    const before = [...document.querySelectorAll<HTMLMediaElement>("video, audio")];

    update(call([{ ...ana, screen: false, screenSound: false, tracks: { audio: ana.tracks.audio, camera: ana.tracks.camera } }, onCamera("bo")]));
    expect(shared.srcObject).toBeNull();
    expect(screenSound.srcObject).toBeNull();
    expect(screen.queryByTestId("group-call-screen-audio")).toBeNull();
    // The faces go from the strip beside the screen back to the grid, in <video>s of their own: the strip's let go too.
    expect(before.filter((e) => !e.isConnected && e.srcObject !== null)).toEqual([]);
    expect(playing(videoOf("ana"))).toBe(ana.tracks.camera);
    expect(playing(voiceOf(ana))).toBe(ana.tracks.audio);
  });

  it("gives every stream back when the call ends, your own picture's too", () => {
    const { unmount } = view(call([onCamera("ana", true), onCamera("bo")], onCamera("me")));
    const elements = [...document.querySelectorAll<HTMLMediaElement>("video, audio")];
    expect(elements).toHaveLength(7);
    expect(elements.every((e) => e.srcObject !== null)).toBe(true);

    unmount();
    expect(elements.filter((e) => e.srcObject !== null)).toEqual([]);
  });

  it("keeps every stream while the call goes on, so no picture or voice blinks out on a redraw", () => {
    const ana = onCamera("ana");
    const bo = onCamera("bo");
    const { update } = view(call([ana, bo]));
    const elements = [...document.querySelectorAll<HTMLMediaElement>("video, audio")];
    const streams = elements.map((e) => e.srcObject);
    expect(streams.every(Boolean)).toBe(true);

    update({ ...call([{ ...ana, speaking: true }, { ...bo, mic: false }]), activeSpeaker: "ana" });
    update({ ...call([ana, { ...bo, speaking: true }]), activeSpeaker: "bo" });
    const now = [...document.querySelectorAll<HTMLMediaElement>("video, audio")];
    expect(now).toHaveLength(elements.length);
    expect(now.every((e, i) => e === elements[i])).toBe(true);
    expect(elements.every((e, i) => e.srcObject === streams[i])).toBe(true);
  });
});
