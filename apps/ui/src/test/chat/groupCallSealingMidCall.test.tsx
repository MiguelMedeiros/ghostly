import "fake-indexeddb/auto";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOtherCalls } from "@ghostly/react";
import { toBase64Url } from "@ghostly/core";
import type { GroupView } from "@ghostly/browser/shared/types";
import { GroupCallButton } from "../../components/GroupCallButton";
import type { LivekitModule } from "../../hooks/useGroupCall";
import type { GroupCallPass } from "../../lib/groupCallPass";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: calls.group.e2ee

/**
 * The group's admin turning end-to-end sealing on or off (WISP 602, `call.e2ee`) while members are in its call: turned
 * on, the unsealed room is left at once, the group's call key taken, and the room joined again sealed, the call window
 * staying open; never joined unsealed meanwhile. A key that doesn't come ends the call saying so, and a browser that
 * can't seal call media ends it with Join call's reason. Turned off, the room is joined again unsealed.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y");
const OPEN = { sfu: "https://sfu.ghostly.test" };
const SEALED = { ...OPEN, e2ee: 1 as const };
const community = (call: GroupView["call"]) =>
  ({ ...groupView({ profile: "community", status: "active", epoch: 1, name: "Club", members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }] }), call }) as GroupView;
const pass = (): GroupCallPass => ({ url: "wss://sfu.ghostly.test", token: "pass-1", room: "g_group-1", identity: ME, expiresIn: 600 });
const callKey = (epoch: number, fill: number) => ({ epoch, key: toBase64Url(new Uint8Array(32).fill(fill)) });
const asks = (method: string) => fakeEngine.calls.filter((c) => (c.method as string) === method);

class FakeKeyProvider {
  static providers: FakeKeyProvider[] = [];
  readonly keys: number[][] = [];
  readonly setEpochKey = vi.fn(async (_epoch: number, key: ArrayBuffer) => { this.keys.push([...new Uint8Array(key)]); });
  readonly dispose = vi.fn();
  constructor() { FakeKeyProvider.providers.push(this); }
}

class FakeRoom {
  static rooms: FakeRoom[] = [];
  readonly remoteParticipants = new Map();
  readonly activeSpeakers = [];
  private readonly listeners = new Map<string, () => void>();
  get hasE2EESetup() { return !!this.options.encryption; }
  isE2EEEnabled = false;
  readonly localParticipant = {
    identity: ME, name: "Me", isMicrophoneEnabled: false, isCameraEnabled: false, isScreenShareEnabled: false, isSpeaking: false, isE2EEEnabled: false,
    trackPublications: new Map(), getTrackPublication: () => undefined,
    setMicrophoneEnabled: vi.fn(async (on: boolean) => { this.localParticipant.isMicrophoneEnabled = on; }),
  };
  readonly connect = vi.fn(async (_url: string, _token: string, _options?: unknown) => {});
  readonly disconnect = vi.fn(async () => this.listeners.get("disconnected")?.());
  readonly setE2EEEnabled = vi.fn(async (on: boolean) => { this.isE2EEEnabled = on; this.localParticipant.isE2EEEnabled = on; });
  constructor(readonly options: { encryption?: { keyProvider: FakeKeyProvider; worker: unknown } }) { FakeRoom.rooms.push(this); }
  on(event: string, listener: () => void) { this.listeners.set(event, listener); return this; }
}
const RoomEvent = new Proxy({}, { get: (_, name) => (name === "Disconnected" ? "disconnected" : String(name)) });
const loadLivekit = async () => ({
  Room: FakeRoom, RoomEvent, Track: { Source: {} }, GroupCallKeyProvider: FakeKeyProvider, isE2EESupported: () => true, e2eeWorker: () => ({ terminate() {} }),
}) as unknown as LivekitModule;

/** A browser that can seal call media (RTCRtpScriptTransform); the test DOM has neither it nor Insertable Streams. */
const canSeal = () => Object.defineProperty(window, "RTCRtpScriptTransform", { configurable: true, value: class {} });

/** The engine's `groupCallKey`, answered only when the test gives the key. */
function keyLater() {
  let give!: (key: ReturnType<typeof callKey>) => void;
  const answer = new Promise<ReturnType<typeof callKey>>((done) => { give = done; });
  fakeEngine.on("groupCallKey", () => answer);
  return (key: ReturnType<typeof callKey>) => act(async () => { give(key); await answer; });
}

async function inCall(call: GroupView["call"]) {
  const group = community(call);
  fakeEngine.update({ groups: [group] });
  const view = renderApp(<GroupCallButton group={group} loadLivekit={loadLivekit} />);
  await view.user.click(screen.getByTestId("group-call-join"));
  await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
  expect(screen.getByTestId("group-call")).toBeInTheDocument();
  return view;
}

/** The admin's change to the group's call, as the group's view brings it. */
function adminSets(view: Awaited<ReturnType<typeof inCall>>, call: GroupView["call"]) {
  const group = community(call);
  act(() => fakeEngine.update({ groups: [group] }));
  view.rerender(<GroupCallButton group={group} loadLivekit={loadLivekit} />);
}

const sealedRooms = () => FakeRoom.rooms.map((r) => !!r.options.encryption);
const settle = (ms = 100) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

beforeEach(() => {
  fakeEngine.on("groupCallToken", () => pass());
});

afterEach(() => {
  vi.useRealTimers();
  FakeRoom.rooms = [];
  FakeKeyProvider.providers = [];
  endOtherCalls(Symbol("none"));
  Reflect.deleteProperty(window, "RTCRtpScriptTransform");
});

describe("Sealing turned on or off by the admin during a group call", () => {
  it("turned on: leaves the unsealed room at once, takes the key and joins again sealed, the call window open", async () => {
    canSeal();
    const give = keyLater();
    const view = await inCall(OPEN);
    expect(asks("groupCallKey")).toHaveLength(0);

    adminSets(view, SEALED);
    await waitFor(() => expect(asks("groupCallKey")).toHaveLength(1));
    // Out of the unsealed room before the key is here, and no room joined meanwhile.
    await waitFor(() => expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled());
    await settle();
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();

    await give(callKey(1, 5));
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", { autoSubscribe: false }));
    expect(sealedRooms()).toEqual([false, true]);
    expect(FakeRoom.rooms[1].setE2EEEnabled).toHaveBeenCalledWith(true);
    expect(FakeKeyProvider.providers.map((p) => p.keys)).toEqual([[Array(32).fill(5)]]);
    await settle();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
    expect(FakeRoom.rooms[1].disconnect).not.toHaveBeenCalled();
    // The microphone, on in the unsealed room, is on again in the sealed one.
    await waitFor(() => expect(FakeRoom.rooms[1].localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, expect.anything()));
  });

  it("turned on: a member who muted joins the sealed room muted", async () => {
    canSeal();
    fakeEngine.on("groupCallKey", () => callKey(1, 5));
    const view = await inCall(OPEN);
    await waitFor(() => expect(FakeRoom.rooms[0].localParticipant.isMicrophoneEnabled).toBe(true));
    await view.user.click(screen.getByTestId("group-call-mic"));
    expect(FakeRoom.rooms[0].localParticipant.isMicrophoneEnabled).toBe(false);

    adminSets(view, SEALED);
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalled());
    await settle();
    expect(sealedRooms()).toEqual([false, true]);
    expect(FakeRoom.rooms[1].localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("turned on, with a key that never comes: waits out of the room while it is asked again, then ends the call saying the key isn't here", async () => {
    canSeal();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fakeEngine.on("groupCallKey", () => null);
    const view = await inCall(OPEN);

    adminSets(view, SEALED);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(screen.getByTestId("group-call")).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("Can't join yet: the call's key isn't here");
    expect(asks("groupCallKey").length).toBeGreaterThan(1);
    // Never joined again, unsealed or not.
    expect(FakeRoom.rooms).toHaveLength(1);
  });

  it("turned on in a browser that can't seal call media: ends the call with the reason Join call gives", async () => {
    fakeEngine.on("groupCallKey", () => callKey(1, 5));
    const view = await inCall(OPEN);

    adminSets(view, SEALED);
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    const title = screen.getByTestId("group-call-problem-notice-title").textContent;
    expect(title).toBe("Can't join this sealed call here");
    await settle();
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();

    await view.user.click(within(screen.getByTestId("group-call-problem")).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
    await view.user.click(screen.getByTestId("group-call-join"));
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent(title!);
  });

  it("turned on then off again before the key came: joins again unsealed, and the late key joins nothing", async () => {
    canSeal();
    const give = keyLater();
    const view = await inCall(OPEN);

    adminSets(view, SEALED);
    await waitFor(() => expect(asks("groupCallKey")).toHaveLength(1));
    await waitFor(() => expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled());
    adminSets(view, OPEN);
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalled());
    await give(callKey(1, 5));
    await settle();
    expect(sealedRooms()).toEqual([false, false]);
    expect(FakeRoom.rooms[1].disconnect).not.toHaveBeenCalled();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
  });

  it("turned on, the app closed before the key came: joins nothing when it comes", async () => {
    canSeal();
    const give = keyLater();
    const view = await inCall(OPEN);

    adminSets(view, SEALED);
    await waitFor(() => expect(asks("groupCallKey")).toHaveLength(1));
    view.unmount();
    await give(callKey(1, 5));
    await settle();
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();
  });

  it("turned off: joins again unsealed, the call window open", async () => {
    canSeal();
    fakeEngine.on("groupCallKey", () => callKey(1, 5));
    const view = await inCall(SEALED);
    expect(sealedRooms()).toEqual([true]);

    adminSets(view, OPEN);
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", undefined));
    expect(sealedRooms()).toEqual([true, false]);
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();
    await settle();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
  });

  it("turned off: a member who muted joins the unsealed room muted", async () => {
    canSeal();
    fakeEngine.on("groupCallKey", () => callKey(1, 5));
    const view = await inCall(SEALED);
    await waitFor(() => expect(FakeRoom.rooms[0].localParticipant.isMicrophoneEnabled).toBe(true));
    await view.user.click(screen.getByTestId("group-call-mic"));
    expect(FakeRoom.rooms[0].localParticipant.isMicrophoneEnabled).toBe(false);

    adminSets(view, OPEN);
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalled());
    await settle();
    expect(sealedRooms()).toEqual([true, false]);
    expect(FakeRoom.rooms[1].localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("turned off: a member with the mic on keeps it on in the unsealed room", async () => {
    canSeal();
    fakeEngine.on("groupCallKey", () => callKey(1, 5));
    const view = await inCall(SEALED);
    await waitFor(() => expect(FakeRoom.rooms[0].localParticipant.isMicrophoneEnabled).toBe(true));

    adminSets(view, OPEN);
    await waitFor(() => expect(FakeRoom.rooms[1]?.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, expect.anything()));
    expect(sealedRooms()).toEqual([true, false]);
  });
});
