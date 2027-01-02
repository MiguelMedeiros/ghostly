import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anyCallOn, endOtherCalls, setCallOn } from "@ghostly/react";
import type { GroupView } from "@ghostly/browser/shared/types";
import { GroupCallButton } from "../../components/GroupCallButton";
import type { LivekitModule } from "../../hooks/useGroupCall";
import { useCallsUnderLock } from "../../lib/callUnderLock";
import { passRefreshInMs, type GroupCallPass } from "../../lib/groupCallPass";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: calls.group

/**
 * Join call in a group's header (WISP 602): only in a group with a call node, the pass asked of the engine
 * (`groupCallToken`), the room joined on a fake LiveKit (no WebRTC in the test DOM), the two refusals said apart with
 * Try again, the pass asked again before it runs out without leaving the room, one call at a time with a 1:1 call, and
 * off where this app cannot join one (the Linux Desktop).
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/** The Android app's `call_service` (CallService.kt) and its notification's Hang up (`call-hang-up`). */
const tauri = vi.hoisted(() => {
  const answer = async (command: string, _args?: unknown): Promise<unknown> => (command === "call_service" ? true : command === "native_notification_permission" ? "granted" : undefined);
  return { answer, invoke: vi.fn(answer), hangUp: undefined as (() => void) | undefined };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  listen: async (name: string, handler: () => void) => {
    if (name !== "call-hang-up") return () => {};
    tauri.hangUp = handler;
    return () => { if (tauri.hangUp === handler) tauri.hangUp = undefined; };
  },
  getVersion: async () => "0.4.0",
}));
const serviceTold = () => tauri.invoke.mock.calls.filter(([command]) => command === "call_service").map(([, args]) => (args as { call: unknown }).call);

const ME = "me".padEnd(52, "y");
const CALL = { sfu: "https://sfu.ghostly.test" };
const community = (patch: Partial<GroupView> = {}) =>
  ({ ...groupView({ profile: "community", status: "active", epoch: 1, name: "Club", members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }] }), call: CALL, ...patch }) as GroupView;
const pass = (over: Partial<GroupCallPass> = {}): GroupCallPass =>
  ({ url: "wss://sfu.ghostly.test", token: "pass-1", room: "g_group-1", identity: ME, expiresIn: 600, ...over });

/** The engine's `groupCallToken`, not in `EngineApi` until the engine's slice lands. */
const answerPass = (handler: (params: { groupId: string }) => unknown) =>
  (fakeEngine as unknown as { on(method: string, h: typeof handler): void }).on("groupCallToken", handler);
const passAsks = () => fakeEngine.calls.filter((c) => (c.method as string) === "groupCallToken").map((c) => c.params);

/** Someone else in the room, as LiveKit hands them over: the name is the node's. */
const remote = (identity: string, name: string) => ({
  identity, name, isMicrophoneEnabled: true, isCameraEnabled: false, isScreenShareEnabled: false, isSpeaking: false, getTrackPublication: () => undefined,
});

class FakeRoom {
  static rooms: FakeRoom[] = [];
  /** Who is already in the next room joined. */
  static others: ReturnType<typeof remote>[] = [];
  /** The next room's connect waits on it, when set. */
  static connecting: Promise<void> | null = null;
  readonly remoteParticipants = new Map(FakeRoom.others.map((p) => [p.identity, p]));
  readonly activeSpeakers = [];
  private readonly listeners = new Map<string, (...args: unknown[]) => void>();
  readonly localParticipant = {
    identity: ME, name: "Me", isMicrophoneEnabled: false, isCameraEnabled: false, isScreenShareEnabled: false, isSpeaking: false,
    trackPublications: new Map(), getTrackPublication: () => undefined,
    setMicrophoneEnabled: vi.fn(async function (this: { isMicrophoneEnabled: boolean }, on: boolean) { this.isMicrophoneEnabled = on; }),
  };
  readonly connect = vi.fn(async (_url: string, _token: string, _options?: unknown) => { if (FakeRoom.connecting) await FakeRoom.connecting; });
  readonly disconnect = vi.fn(async () => this.listeners.get("disconnected")?.());
  constructor() { FakeRoom.rooms.push(this); }
  on(event: string, listener: (...args: unknown[]) => void) { this.listeners.set(event, listener); return this; }
  /** The node closing the room on this device, with LiveKit's reason (`DisconnectReason`). */
  drop(reason: number) { this.listeners.get("disconnected")?.(reason); }
  /** A room event with nothing more, as LiveKit says it (its `RoomEvent` name). */
  say(event: string) { this.listeners.get(event)?.(); }
  /** Someone comes into the room, as LiveKit says it. */
  arrive(person: ReturnType<typeof remote>) {
    this.remoteParticipants.set(person.identity, person);
    this.listeners.get("ParticipantConnected")?.();
  }
}
const RoomEvent = new Proxy({}, { get: (_, name) => (name === "Disconnected" ? "disconnected" : String(name)) });
const loadLivekit = async () => ({ Room: FakeRoom, RoomEvent, Track: { Source: {} } }) as unknown as LivekitModule;

function joinButton(group = community()) {
  fakeEngine.update({ groups: [group] });
  return renderApp(<GroupCallButton group={group} loadLivekit={loadLivekit} />);
}

afterEach(() => {
  FakeRoom.rooms = [];
  FakeRoom.others = [];
  FakeRoom.connecting = null;
  endOtherCalls(Symbol("none"));
  vi.useRealTimers();
});

describe("Join call in a group's header", () => {
  it("shows in a group with a call node and in no other", () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [community({ call: undefined } as Partial<GroupView>)] });
    const { rerender } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(screen.getByTestId("group-name")).toHaveTextContent("Club");
    expect(screen.queryByTestId("group-call-join")).toBeNull();
    act(() => fakeEngine.update({ groups: [community()] }));
    rerender(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>);
    expect(screen.getByTestId("group-call-join")).toHaveAccessibleName("Join call");
  });

  it("reads as Join call, not as a video call: its label on it, a phone, in the call's colour", () => {
    joinButton();
    const join = screen.getByTestId("group-call-join");
    expect(join).toHaveTextContent("Join call");
    expect(join.querySelector("path")?.getAttribute("d")).toMatch(/^M22 16\.92/);
    expect(join.querySelector("rect")).toBeNull();
    expect(join).toHaveClass("text-accent", "bg-accent/15");
    expect(join.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    // Folded under 640 px of header: beside Share link's label it left a long name 35 px wide (pt at 540).
    expect(screen.getByText("Join call", { selector: "span" })).toHaveClass("@max-[640px]/group-head:hidden");
    // Off (Hide my IP with no relay, the Linux Desktop…), its edge in forced colors greys as the rest of it does.
    expect(join).toHaveClass("forced-colors:aria-disabled:border-[color:GrayText]");
  });

  it("asks the node for a pass, joins its room with it and opens the call; Leave call closes it", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    expect(await screen.findByTestId("group-call")).toBeInTheDocument();
    expect(passAsks()).toEqual([{ groupId: "group-1" }]);
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", undefined));
    await waitFor(() => expect(anyCallOn()).toBe(true));
    await user.click(screen.getByTestId("group-call-leave"));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();
    expect(anyCallOn()).toBe(false);
    // Joined again, even while the first pass holds: the node is asked again, so it applies what the admin did since.
    answerPass(() => pass({ token: "pass-2" }));
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-2", undefined));
    expect(passAsks()).toHaveLength(2);
  });

  it("Join call after the admin took you out while you were away asks the node, which refuses, and never joins with the pass held", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    await user.click(screen.getByTestId("group-call-leave"));
    // Out of the room, the admin's remove bans the key: the node now refuses it a pass.
    answerPass(() => { throw new Error("The call node refused the pass (403)"); });
    await user.click(screen.getByTestId("group-call-join"));
    expect(await screen.findByTestId("group-call-problem")).toBeInTheDocument();
    expect(passAsks()).toHaveLength(2);
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(screen.queryByTestId("group-call")).toBeNull();
  });

  it("after the admin names another node, Join call asks it for a pass, not the old node's still held", async () => {
    answerPass(() => pass());
    const group = community();
    const { user, rerender } = joinButton(group);
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", undefined));
    await user.click(screen.getByTestId("group-call-leave"));
    const moved = community({ call: { sfu: "https://call.example.com" } } as Partial<GroupView>);
    answerPass(() => pass({ url: "wss://call.example.com", token: "pass-2" }));
    fakeEngine.update({ groups: [moved] });
    rerender(<GroupCallButton group={moved} loadLivekit={loadLivekit} />);
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://call.example.com", "pass-2", undefined));
    expect(passAsks()).toHaveLength(2);
  });

  it("a refused pass says so in one line, Try again asks again and joins", async () => {
    answerPass(() => { throw new Error("The call node refused the pass (403)"); });
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    expect(await screen.findByTestId("group-call-problem-notice-title")).toHaveTextContent("You're not let into this call yet");
    expect(screen.queryByTestId("group-call")).toBeNull();
    // A thumb's height on any touch screen, a phone on its side (768 px wide or more) too.
    for (const control of [screen.getByRole("button", { name: "Close" }), screen.getByTestId("group-call-retry")]) {
      expect(control).toHaveClass("min-h-8", "touch:min-h-11");
      expect(control).not.toHaveClass("max-md:min-h-11");
    }
    answerPass(() => pass());
    await user.click(screen.getByTestId("group-call-retry"));
    expect(await screen.findByTestId("group-call")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
    expect(passAsks()).toHaveLength(2);
  });

  // Try again goes with the box it stands in: as Close, it hands the focus to Join call, or it fell to the page's body,
  // and the call window opened from there had nothing to give it back to on Leave call.
  it("Try again by keyboard hands the focus to Join call, refused again or joined, and Leave call gives it back there", async () => {
    answerPass(() => { throw new Error("The call node refused the pass (403)"); });
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    act(() => screen.getByTestId("group-call-retry").focus());
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("group-call-problem")).toBeInTheDocument();
    expect(screen.getByTestId("group-call-join")).toHaveFocus();
    answerPass(() => pass());
    act(() => screen.getByTestId("group-call-retry").focus());
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("group-call")).toBeInTheDocument();
    await user.click(screen.getByTestId("group-call-leave"));
    expect(screen.getByTestId("group-call-join")).toHaveFocus();
  });

  it("the engine's own refusals, not let in by the node or not a member, say the refused line too", async () => {
    for (const refusal of [
      "sfu.ghostly.test did not let you into the group's call. Try again in a minute.",
      "You are not in this group, so you can't join its call",
    ]) {
      answerPass(() => { throw new Error(refusal); });
      const { user, unmount } = joinButton();
      await user.click(screen.getByTestId("group-call-join"));
      expect(await screen.findByTestId("group-call-problem-notice-title")).toHaveTextContent("You're not let into this call yet");
      unmount();
    }
  });

  it("a node it cannot reach says another line, its English behind the ⓘ", async () => {
    answerPass(() => { throw new Error("fetch failed"); });
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    expect(await screen.findByTestId("group-call-problem-notice-title")).toHaveTextContent("Couldn't reach the group's call");
    await user.click(screen.getByTestId("group-call-problem-notice-info"));
    expect(screen.getByTestId("group-call-problem-notice-details")).toHaveTextContent("fetch failed");
    expect(screen.getByTestId("group-call-retry")).toBeInTheDocument();
  });

  it("asks for the next pass before this one runs out, and stays in the room it joined", async () => {
    expect(passRefreshInMs(600)).toBe(540_000);
    expect(passRefreshInMs(60)).toBe(48_000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    answerPass(() => pass({ token: `pass-${++n}` }));
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    await act(async () => { await vi.advanceTimersByTimeAsync(539_000); });
    expect(passAsks()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(passAsks()).toHaveLength(2);
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(FakeRoom.rooms[0].disconnect).not.toHaveBeenCalled();
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("Join call pressed while in the call opens its window whole again, and stays in the room it joined", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    answerPass(() => pass({ token: `pass-${++n}` }));
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    // The next pass, asked before this one runs out, is held for a join after a drop.
    await act(async () => { await vi.advanceTimersByTimeAsync(541_000); });
    expect(passAsks()).toHaveLength(2);
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    // From the small window, the header's Join call is in reach.
    await user.click(screen.getByTestId("group-call-join"));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // Not joined again with the newer pass held: everyone saw this member leave and come back.
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(FakeRoom.rooms[0].disconnect).not.toHaveBeenCalled();
    expect(passAsks()).toHaveLength(2);
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "false");
    localStorage.removeItem("ghostly_group_call_mini");
  });

  it("on a 1:1 call, Join call asks to end it first; a 1:1 call answered later ends the group's", async () => {
    answerPass(() => pass());
    const other = Symbol("1:1 call"), hangUp = vi.fn();
    setCallOn(other, hangUp);
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    expect(screen.getByTestId("group-call-end-other")).toBeInTheDocument();
    expect(passAsks()).toHaveLength(0);
    await user.click(screen.getByTestId("group-call-end-other-confirm"));
    expect(hangUp).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("group-call")).toBeInTheDocument();
    await waitFor(() => expect(anyCallOn()).toBe(true));
    // "End and answer" in a chat
    act(() => { endOtherCalls(other); });
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(FakeRoom.rooms[0].disconnect).toHaveBeenCalled();
  });

  it("a 1:1 call answered while the pass is asked for: Join call asks to end it before joining, and asks the node again then", async () => {
    let give!: (p: GroupCallPass) => void;
    answerPass(() => new Promise<GroupCallPass>((resolve) => { give = resolve; }));
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(passAsks()).toHaveLength(1));
    // Answered in a chat meanwhile, with no group call on yet to end.
    const other = Symbol("1:1 call"), hangUp = vi.fn();
    setCallOn(other, hangUp);
    await act(async () => { give(pass()); });
    expect(await screen.findByTestId("group-call-end-other")).toBeInTheDocument();
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(FakeRoom.rooms).toHaveLength(0);
    expect(hangUp).not.toHaveBeenCalled();
    answerPass(() => pass({ token: "pass-2" }));
    await user.click(screen.getByTestId("group-call-end-other-confirm"));
    expect(hangUp).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-2", undefined));
    expect(passAsks()).toHaveLength(2);
  });

  it("names each tile by the group's own names, whatever name the node gave, and says who is not in the group", async () => {
    const ana = "ana".padEnd(46, "a") + "ana111", other = "ana".padEnd(46, "b") + "ana222", stranger = "zz".padEnd(46, "z") + "zzz333";
    const members = [{ key: ME, role: "member", me: true, online: true, missing: 0 }, ...[ana, other].map((key) => ({ key, role: "member", me: false, online: true, missing: 0, nick: "Ana" }))];
    // The node calls the second Ana "Miguel", and someone outside the roster "Ana".
    FakeRoom.others = [remote(ana, "Ana"), remote(other, "Miguel"), remote(stranger, "Ana")];
    answerPass(() => pass());
    const { user } = joinButton(community({ members } as Partial<GroupView>));
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(screen.getAllByTestId("group-call-tile")).toHaveLength(4));
    const tileOf = (identity: string) => screen.getAllByTestId("group-call-tile").find((tile) => tile.dataset.identity === identity)!;
    expect(tileOf(ME)).toHaveTextContent("You");
    expect(tileOf(ana)).toHaveTextContent("Ana ⁦(…ana111)⁩");
    expect(tileOf(other)).toHaveTextContent("Ana ⁦(…ana222)⁩");
    expect(tileOf(other)).not.toHaveTextContent("Miguel");
    expect(tileOf(stranger)).toHaveTextContent("Not in this group (…zzz333)");
  });

  it("says Connected to a screen reader once in the room, not while connecting, and not the people already there as joining", async () => {
    const ana = "ana".padEnd(52, "a"), bo = "bo".padEnd(52, "b");
    const members = [{ key: ME, role: "member", me: true, online: true, missing: 0 }, ...[[ana, "Ana"], [bo, "Bo"]].map(([key, nick]) => ({ key, role: "member", me: false, online: true, missing: 0, nick }))];
    FakeRoom.others = [remote(ana, "Ana")];
    let connect!: () => void;
    FakeRoom.connecting = new Promise<void>((resolve) => { connect = resolve; });
    answerPass(() => pass());
    const { user } = joinButton(community({ members } as Partial<GroupView>));
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    const news = () => [...screen.getByTestId("group-call-news").querySelectorAll("p")].map((p) => p.textContent);
    expect(news()).toEqual([]);

    await act(async () => { connect(); });
    await waitFor(() => expect(screen.getAllByTestId("group-call-tile")).toHaveLength(2));
    expect(news()).toEqual(["Connected"]);

    act(() => FakeRoom.rooms[0].arrive(remote(bo, "Bo")));
    await waitFor(() => expect(news()).toEqual(["Bo joined"]));
  });

  // A dropped link mid-call: LiveKit lost its path to the node and was getting it back, and the lock screen showed the
  // group's call connected, its time running, as if everyone could still hear you. A 1:1 call says Reconnecting there.
  it("on the lock screen, says Reconnecting while the room gets its path to the node back, and connected again after", async () => {
    const LockCard = () => { const c = useCallsUnderLock()[0]; return <p data-testid="lock-card" data-at={c?.startedAt ?? ""}>{c?.state ?? "none"}</p>; };
    answerPass(() => pass());
    const group = community();
    fakeEngine.update({ groups: [group] });
    const { user } = renderApp(<><GroupCallButton group={group} loadLivekit={loadLivekit} /><LockCard /></>);
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(screen.getByTestId("lock-card")).toHaveTextContent("connected"));
    // The time goes on from when the call first connected, not from 00:00 after each drop.
    const at = screen.getByTestId("lock-card").dataset.at;
    expect(at).toMatch(/^\d+$/);
    for (const lost of ["Reconnecting", "SignalReconnecting"]) {
      await new Promise((r) => setTimeout(r, 5));
      act(() => FakeRoom.rooms[0].say(lost));
      expect(screen.getByTestId("lock-card")).toHaveTextContent(/^reconnecting$/);
      act(() => FakeRoom.rooms[0].say("Reconnected"));
      expect(screen.getByTestId("lock-card")).toHaveTextContent(/^connected$/);
      expect(screen.getByTestId("lock-card").dataset.at).toBe(at);
    }
    // LiveKit gave up: the call is over, nothing is left on the lock screen.
    act(() => FakeRoom.rooms[0].say("Reconnecting"));
    await act(async () => FakeRoom.rooms[0].drop(0));
    expect(screen.getByTestId("lock-card")).toHaveTextContent("none");
  });
});

describe("a group call in the Android app", () => {
  const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36";
  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
    tauri.invoke.mockClear();
    tauri.invoke.mockImplementation(tauri.answer);
    tauri.hangUp = undefined;
  });

  // Out of sight (Home, the screen off) Android silences the microphone of an app with no call service: the others in
  // the room stopped hearing the phone within seconds, as in a 1:1 call before lib/callService.ts.
  it("holds the call service from the microphone on to Leave call, and the notification's Hang up leaves the room", async () => {
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID);
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }]));
    // Muted, it holds on: from the background Android would refuse to start it again.
    await user.click(screen.getByTestId("group-call-mic"));
    expect(serviceTold()).toEqual([{ name: "Club", video: false }]);
    await user.click(screen.getByTestId("group-call-leave"));
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }, null]));

    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(tauri.hangUp).toBeDefined());
    act(() => tauri.hangUp!());
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(FakeRoom.rooms[1].disconnect).toHaveBeenCalled();
    expect(serviceTold()[serviceTold().length - 1]).toBeNull();
  });

  // Past GROUP_CALL_MUTED_ABOVE people the call joins muted: a listener sent to Home or with the screen off had no call
  // service, and Android froze the app out of sight, the call with it.
  it("holds the call service for a call joined muted, and tells it again once the microphone is on", async () => {
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID);
    FakeRoom.others = Array.from({ length: 8 }, (_, i) => remote(`p${i}`.padEnd(52, "x"), `P${i}`));
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(screen.getByTestId("group-call")).toHaveAttribute("data-count", "9"));
    expect(FakeRoom.rooms[0].localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }]));
    // Held: turning the microphone on asks nothing more.
    await user.click(screen.getByTestId("group-call-mic"));
    await waitFor(() => expect(FakeRoom.rooms[0].localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, expect.anything()));
    expect(serviceTold()).toEqual([{ name: "Club", video: false }]);
    await user.click(screen.getByTestId("group-call-leave"));
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }, null]));
  });

  it("tells the call service again once the microphone is on, when its start was refused before it was allowed", async () => {
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID);
    // Android 14 and up: no microphone service before RECORD_AUDIO is granted (CallTypes.kt): the start holds only the
    // call's sound, and says false.
    let allowed = false;
    tauri.invoke.mockImplementation(async (command: string) => (command === "call_service" ? allowed : tauri.answer(command)));
    FakeRoom.others = Array.from({ length: 8 }, (_, i) => remote(`p${i}`.padEnd(52, "x"), `P${i}`));
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }]));
    allowed = true;
    await user.click(screen.getByTestId("group-call-mic"));
    await waitFor(() => expect(serviceTold()).toEqual([{ name: "Club", video: false }, { name: "Club", video: false }]));
    // Muted again, it is not told again: it holds.
    await user.click(screen.getByTestId("group-call-mic"));
    await user.click(screen.getByTestId("group-call-mic"));
    expect(serviceTold()).toHaveLength(2);
  });

  // Android takes one permission ask at a time: the microphone's, asked as the room was joined while the notifications
  // dialog was up, was cancelled, the WebView took that for a grant, and the call began muted with a device error.
  it("asks for notifications only once the join's own microphone ask is over", async () => {
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID);
    tauri.invoke.mockImplementation(async (command: string, args?: unknown) =>
      (command === "native_notification_permission" ? ((args as { request: boolean }).request ? "granted" : "default") : tauri.answer(command)));
    const noticesAsked = () => tauri.invoke.mock.calls.filter(([command, args]) => command === "native_notification_permission" && (args as { request: boolean }).request).length;
    let connected!: () => void;
    FakeRoom.connecting = new Promise((done) => { connected = done; });
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    let micAnswered!: () => void;
    FakeRoom.rooms[0].localParticipant.setMicrophoneEnabled.mockImplementationOnce(async function (this: { isMicrophoneEnabled: boolean }) {
      await new Promise<void>((done) => { micAnswered = done; });
      this.isMicrophoneEnabled = true;
    });
    await new Promise((done) => setTimeout(done, 20));
    expect(noticesAsked()).toBe(0);

    await act(async () => connected());
    await waitFor(() => expect(FakeRoom.rooms[0].localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, expect.anything()));
    await new Promise((done) => setTimeout(done, 20));
    expect(noticesAsked()).toBe(0);

    await act(async () => micAnswered());
    await waitFor(() => expect(noticesAsked()).toBe(1));
  });

  it("holds nothing outside the Android app", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.localParticipant.setMicrophoneEnabled).toHaveBeenCalled());
    expect(serviceTold()).toEqual([]);
  });
});

describe("Join call with Hide my IP from contacts on", () => {
  const TURN = { urls: "turn:turn.sfu.ghostly.test:3478", username: "u", credential: "c" };
  const hideIp = (group: GroupView) => {
    fakeEngine.update({ settings: { ...fakeEngine.state.settings, relayOnly: true } });
    return joinButton(group);
  };

  it("asks once before the node sees this device's IP, then joins through the node's relay alone", async () => {
    answerPass(() => pass({ iceServers: [{ urls: "stun:sfu.ghostly.test:3478" }, TURN] }));
    const { user } = hideIp(community({ id: "group-hide-ip" }));
    await user.click(screen.getByTestId("group-call-join"));
    expect(screen.getByTestId("group-call-hide-ip")).toHaveTextContent("Join with Hide my IP on?");
    await user.click(screen.getByTestId("group-call-hide-ip-info"));
    expect(screen.getByTestId("group-call-hide-ip-info-text")).toHaveTextContent("see this device's IP");
    await user.click(screen.getByTestId("group-call-hide-ip-cancel"));
    expect(screen.queryByTestId("group-call-hide-ip")).toBeNull();
    expect(passAsks()).toHaveLength(0);

    await user.click(screen.getByTestId("group-call-join"));
    await user.click(screen.getByTestId("group-call-hide-ip-confirm"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", {
      rtcConfig: { iceServers: [{ urls: ["turn:turn.sfu.ghostly.test:3478"], username: "u", credential: "c" }], iceTransportPolicy: "relay" },
    }));
    expect(passAsks()).toEqual([{ groupId: "group-hide-ip" }]);

    // Asked once: joining again goes straight in.
    await user.click(screen.getByTestId("group-call-leave"));
    await user.click(screen.getByTestId("group-call-join"));
    expect(screen.queryByTestId("group-call-hide-ip")).toBeNull();
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalled());
  });

  it("asks again when the admin names another call node: the yes was for the node it was given for", async () => {
    answerPass(() => pass({ iceServers: [TURN] }));
    const group = community({ id: "group-new-node" });
    const { user, rerender } = hideIp(group);
    await user.click(screen.getByTestId("group-call-join"));
    await user.click(screen.getByTestId("group-call-hide-ip-confirm"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    await user.click(screen.getByTestId("group-call-leave"));

    const moved = { ...group, call: { sfu: "https://call.example.com" } };
    act(() => fakeEngine.update({ groups: [moved] }));
    rerender(<GroupCallButton group={moved} loadLivekit={loadLivekit} />);
    await user.click(screen.getByTestId("group-call-join"));
    expect(screen.getByTestId("group-call-hide-ip")).toBeInTheDocument();
    expect(FakeRoom.rooms).toHaveLength(1);
  });

  it("in the call, a node the admin names meanwhile is not asked for the next pass: the yes was for the one joined", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    answerPass(() => pass({ token: `pass-${++n}`, iceServers: [TURN] }));
    const group = community({ id: "group-node-mid-call" });
    const { user, rerender } = hideIp(group);
    await user.click(screen.getByTestId("group-call-join"));
    await user.click(screen.getByTestId("group-call-hide-ip-confirm"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    expect(passAsks()).toHaveLength(1);

    const moved = { ...group, call: { sfu: "https://call.example.com" } };
    act(() => fakeEngine.update({ groups: [moved] }));
    rerender(<GroupCallButton group={moved} loadLivekit={loadLivekit} />);
    // Past the refresh and its retries: the device reached no node it wasn't let to.
    await act(async () => { await vi.advanceTimersByTimeAsync(541_000 + 90_000); });
    expect(passAsks()).toHaveLength(1);
    expect(FakeRoom.rooms).toHaveLength(1);
    expect(screen.getByTestId("group-call")).toBeInTheDocument();

    // The admin names the joined node again: the refresh asks it.
    act(() => fakeEngine.update({ groups: [group] }));
    rerender(<GroupCallButton group={group} loadLivekit={loadLivekit} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(passAsks()).toHaveLength(2);

    // Left, Join call on the new node asks first.
    await user.click(screen.getByTestId("group-call-leave"));
    act(() => fakeEngine.update({ groups: [moved] }));
    rerender(<GroupCallButton group={moved} loadLivekit={loadLivekit} />);
    await user.click(screen.getByTestId("group-call-join"));
    expect(screen.getByTestId("group-call-hide-ip")).toBeInTheDocument();
    expect(passAsks()).toHaveLength(2);
  });

  it("stays off, saying why, when the node gives no relay to go through", async () => {
    answerPass(() => pass({ iceServers: [{ urls: "stun:sfu.ghostly.test:3478" }] }));
    const { user } = hideIp(community({ id: "group-no-relay" }));
    await user.click(screen.getByTestId("group-call-join"));
    await user.click(screen.getByTestId("group-call-hide-ip-confirm"));
    expect(await screen.findByTestId("group-call-problem-notice-title")).toHaveTextContent("Can't join while Hide my IP is on");
    await user.click(screen.getByTestId("group-call-problem-notice-info"));
    expect(screen.getByTestId("group-call-problem-notice-why")).toHaveTextContent("Turn Hide my IP off to join");
    expect(screen.queryByTestId("group-call-retry")).toBeNull();
    expect(screen.getByTestId("group-call-join")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(FakeRoom.rooms).toHaveLength(0);

    await user.click(screen.getByTestId("group-call-join"));
    expect(passAsks()).toHaveLength(1);
    expect(screen.queryByTestId("group-call-hide-ip")).toBeNull();
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("Can't join while Hide my IP is on");

    // Hide my IP off: Join call is back.
    act(() => fakeEngine.update({ settings: { ...fakeEngine.state.settings, relayOnly: false } }));
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");
  });
});

describe("Join call after the admin removed you from the call (WISP 602 § Moderation)", () => {
  /** LiveKit's `DisconnectReason.PARTICIPANT_REMOVED`, and a room the node closed for everyone. */
  const REMOVED = 4, ROOM_DELETED = 5;
  const refused = () => { throw new Error("The call node refused the pass (403)"); };

  it("says the admin removed you, and Join call stays off with that reason while the node refuses the pass", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    answerPass(refused);
    await act(async () => FakeRoom.rooms[0].drop(REMOVED));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("The admin removed you from this call");
    const join = screen.getByTestId("group-call-join");
    expect(join).toHaveAttribute("aria-disabled", "true");
    expect(join).toHaveAccessibleDescription(/The admin removed you from this call/);
    expect(screen.queryByTestId("group-call-retry")).toBeNull();

    // Pressed, the node is asked again (the pass held is not used: the node bans the key), and still refuses.
    await user.click(join);
    await waitFor(() => expect(passAsks()).toHaveLength(2));
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("The admin removed you from this call");
    expect(FakeRoom.rooms).toHaveLength(1);

    // The admin let you back (unban): the next press joins.
    answerPass(() => pass({ token: "pass-2" }));
    await user.click(join);
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-2", undefined));
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
  });

  it("never says it for your own Leave, or a room the node closed for everyone", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    await user.click(screen.getByTestId("group-call-leave"));
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");

    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalled());
    await act(async () => FakeRoom.rooms[1].drop(ROOM_DELETED));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");
  });
});

describe("Join call after this profile joined the call from another device", () => {
  /** LiveKit's `DisconnectReason.DUPLICATE_IDENTITY`: a participant with your key came into the room from elsewhere. */
  const DUPLICATE_IDENTITY = 2;

  it("says the call went on on the other device, and Try again takes it back here", async () => {
    answerPass(() => pass());
    const { user } = joinButton();
    await user.click(screen.getByTestId("group-call-join"));
    await waitFor(() => expect(FakeRoom.rooms[0]?.connect).toHaveBeenCalled());
    await act(async () => FakeRoom.rooms[0].drop(DUPLICATE_IDENTITY));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("You're in this call on another device");
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");

    await user.click(screen.getByTestId("group-call-retry"));
    await waitFor(() => expect(FakeRoom.rooms[1]?.connect).toHaveBeenCalledWith("wss://sfu.ghostly.test", "pass-1", undefined));
    expect(screen.queryByTestId("group-call-problem")).toBeNull();
  });
});

describe("Join call where this app cannot join a group call", () => {
  const LINUX_DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const tauri = window as unknown as { __TAURI_INTERNALS__?: object };
  afterEach(() => {
    delete tauri.__TAURI_INTERNALS__;
    Reflect.deleteProperty(navigator, "userAgent");
  });

  it("is off on the Linux Desktop, its ⓘ sending to the web app in a browser, and asks the node for nothing", async () => {
    Object.defineProperty(navigator, "userAgent", { value: LINUX_DESKTOP, configurable: true });
    tauri.__TAURI_INTERNALS__ = {};
    const asked = vi.fn(() => pass());
    answerPass(asked);
    const { user } = joinButton();
    const join = screen.getByTestId("group-call-join");
    expect(join).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByTestId("group-call-problem")).toBeNull();

    await user.click(screen.getByTestId("group-call-unsupported-info"));
    expect(screen.getByTestId("group-call-unsupported-info")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("Group calls aren't on Linux yet: join from app.ghostly.tools in a browser");
    expect(screen.queryByTestId("group-call-retry")).toBeNull();
    await user.click(screen.getByTestId("group-call-unsupported-info"));
    expect(screen.queryByTestId("group-call-problem")).toBeNull();

    await user.click(join);
    expect(screen.getByTestId("group-call-problem-notice-title")).toHaveTextContent("aren't on Linux yet");
    expect(asked).not.toHaveBeenCalled();
    expect(passAsks()).toHaveLength(0);
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(FakeRoom.rooms).toHaveLength(0);
  });

  it("is on in a browser on Linux, with no ⓘ", () => {
    Object.defineProperty(navigator, "userAgent", { value: LINUX_DESKTOP, configurable: true });
    joinButton();
    expect(screen.getByTestId("group-call-join")).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByTestId("group-call-unsupported-info")).toBeNull();
  });
});
