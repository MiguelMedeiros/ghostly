// covers: calls.group
import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anyCallOn, endOtherCalls, setCallOn } from "@ghostly/react";
import type { GroupView, IceServerSetting } from "@ghostly/browser/shared/types";
import { P2PGroupCallButton, type P2PGroupCallButtonProps, type P2PGroupCallOptions } from "../../components/P2PGroupCallButton";
import type { GroupCall, GroupCallStatus } from "../../hooks/useGroupCall";
import { fakeEngine, groupView } from "../fakeEngine";
import { LANGUAGES, lookup } from "../i18n/locales";
import { renderApp } from "../render";

/**
 * Start call / Join call in the header of a group whose call has no call node (WISP 603): Start call with nobody in
 * it, Join call (N) with 1 to 7, Call is full (8/8) and off at 8; one call at a time with the app's other calls; with
 * "Hide my IP from contacts" on, the profile's own TURN servers alone, and no join without one; the call's window
 * opened and left. The call itself is the host's (`createCall`): here a fake that follows `active`.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y");
const key = (name: string) => name.toLowerCase().padEnd(52, "k");
const people = (n: number) => ["Ana", "Bo", "Cy", "Di", "Ed", "Flo", "Gus", "Hal"].slice(0, n).map((name) => ({ key: key(name), name }));
const group = (patch: Partial<GroupView> = {}) => groupView({ id: "mesh-1", name: "Friends", status: "active", epoch: 1, members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }], ...patch } as Partial<GroupView>);
const TURN: IceServerSetting = { urls: "turn:turn.ghostly.test:3478", username: "ghost", credential: "secret" };

/** The call's status while `active`, as the host's hook would say it; idle while not. */
let status: GroupCallStatus = "connected";
const left = vi.fn(async () => {});
const made = new Map<string, GroupCall>();
function fakeCall(now: GroupCallStatus): GroupCall {
  const had = made.get(now);
  if (had) return had;
  const call: GroupCall = {
    participants: [], activeSpeaker: null, status: now, reconnecting: false, error: null, removedByAdmin: false, joinedElsewhere: false, joinAsking: false, micTrack: null,
    local: { identity: ME, name: "Me", mic: true, camera: false, screen: false, speaking: false, tracks: {} },
    toggleMic: async () => {}, toggleCamera: async () => {}, toggleScreen: async () => {}, switchMicrophone: async () => {}, switchCamera: async () => {}, leave: left,
  };
  made.set(now, call);
  return call;
}
const createCall = vi.fn((active: boolean, _options: P2PGroupCallOptions) => fakeCall(active ? status : "idle"));
/** What the button asked of the call on its last draw. */
const lastAsk = () => createCall.mock.calls[createCall.mock.calls.length - 1]!;
const joinedWith = () => createCall.mock.calls.filter(([active]) => active).map(([, options]) => options);
const lastJoin = () => joinedWith()[joinedWith().length - 1];

const settings = (patch: { relayOnly?: boolean; iceServers?: IceServerSetting[] }) =>
  act(() => fakeEngine.update({ settings: { ...fakeEngine.state.settings, ...patch } }));

function button(props: Partial<P2PGroupCallButtonProps> = {}, options: Parameters<typeof renderApp>[1] = {}) {
  const all: P2PGroupCallButtonProps = { group: group(), occupants: [], createCall, ...props };
  const view = renderApp(<P2PGroupCallButton {...all} />, options);
  return { ...view, again: (more: Partial<P2PGroupCallButtonProps>) => view.rerender(<P2PGroupCallButton {...all} {...more} />) };
}
const join = () => screen.getByTestId("p2p-group-call-join");

beforeEach(() => {
  status = "connected";
  made.clear();
  createCall.mockClear();
  left.mockClear();
});

afterEach(() => {
  endOtherCalls(Symbol("none"));
  localStorage.removeItem("ghostly_group_call_mini");
});

describe("how full the call is", () => {
  it("nobody in it: Start call, a plain phone, that starts it with the profile's servers", async () => {
    const { user } = button();
    expect(join()).toHaveAttribute("data-call", "off");
    expect(join()).toHaveAccessibleName("Start call");
    expect(join()).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByTestId("p2p-group-call-in-call")).toBeNull();
    expect(lastAsk()[0]).toBe(false);
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    const [options] = joinedWith();
    expect(options.relayOnly).toBe(false);
    expect(options.iceServers.length).toBeGreaterThan(0);
    expect(options.iceServers.every((server) => [server.urls].flat().every((url) => url.startsWith("stun:")))).toBe(true);
  });

  it.each([1, 3, 7])("%d in it: Join call (N), in the call's colour, naming them to a hover and a screen reader", async (n) => {
    const { user } = button({ occupants: people(n) });
    expect(join()).toHaveAttribute("data-call", "on");
    expect(join()).toHaveAccessibleName(`Join call (${n})`);
    expect(join()).toHaveTextContent(`Join call (${n})`);
    const who = screen.getByTestId("p2p-group-call-in-call");
    // Each name isolated, so a right-to-left one keeps the sentence in order.
    expect(who.textContent).toContain("In the call: ⁨Ana⁩");
    expect(join()).toHaveAccessibleDescription(who.textContent!);
    expect(join()).toHaveAttribute("title", who.textContent);
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("8 in it: Call is full (8/8), off, and pressed it says why without joining", async () => {
    const { user } = button({ occupants: people(8) });
    expect(join()).toHaveAttribute("data-call", "full");
    expect(join()).toHaveAccessibleName("Call is full (8/8)");
    expect(join()).toHaveAttribute("aria-disabled", "true");
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("Try again when someone leaves.");
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(joinedWith()).toEqual([]);
  });

  it("on a phone, why it is off lies clear of the side notches and scrolls above the home bar, as the SFU call's does", async () => {
    const { user } = button({ occupants: people(8) });
    await user.click(join());
    const problem = screen.getByTestId("p2p-group-call-problem");
    expect(problem).toHaveClass(
      "max-md:left-[max(0.5rem,env(safe-area-inset-left))]",
      "max-md:right-[max(0.5rem,env(safe-area-inset-right))]",
      "max-h-[calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))]",
      "overflow-y-auto",
    );
    expect(problem).not.toHaveClass("max-md:inset-x-2");
  });

  // On a phone on its side (768 px wide or more) it kept the mouse's 36 px beside the header's 44 px Share and ⋮.
  it("is a thumb's 44 px on any touch screen, as the header's Share and ⋮ are, and so are its notice's Close and Try again", async () => {
    const { user, again } = button();
    expect(join()).toHaveClass("min-h-9", "touch:min-h-[44px]", "touch:min-w-[44px]");
    expect(join()).not.toHaveClass("max-md:min-h-[44px]");
    again({ occupants: people(2) });
    expect(join()).toHaveClass("min-h-9", "touch:min-h-[44px]", "touch:min-w-[44px]", "touch:px-[9px]");
    expect(join()).not.toHaveClass("max-md:min-h-[44px]");
    await user.click(join());
    status = "failed";
    again({ occupants: people(2) });
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-retry")).toBeInTheDocument());
    for (const control of [screen.getByRole("button", { name: "Close" }), screen.getByTestId("p2p-group-call-retry")]) {
      expect(control).toHaveClass("min-h-8", "touch:min-h-11");
      expect(control).not.toHaveClass("max-md:min-h-11");
    }
  });

  it("full when the host says so, or at a lower cap it gives", () => {
    const { again } = button({ occupants: people(3), full: true });
    expect(join()).toHaveAccessibleName("Call is full (3/8)");
    again({ occupants: people(4), full: undefined, max: 4 });
    expect(join()).toHaveAccessibleName("Call is full (4/4)");
    again({ occupants: people(3), full: undefined, max: 4 });
    expect(join()).toHaveAccessibleName("Join call (3)");
  });

  it("a call that filled while another call's question was open is not joined", async () => {
    const other = Symbol("1:1 call"), hangUp = vi.fn();
    setCallOn(other, hangUp);
    const { user, again } = button({ occupants: people(7) });
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-end-other")).toBeInTheDocument();
    again({ occupants: people(8) });
    await user.click(screen.getByTestId("p2p-group-call-end-other-confirm"));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(joinedWith()).toEqual([]);
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("Call is full (8/8)");
  });

  it("in the call from another tab: says so, off, and pressed it joins nothing; in the call here, it stays in it", async () => {
    const { user, again } = button({ occupants: people(2), elsewhere: true });
    expect(join()).toHaveAttribute("data-call", "elsewhere");
    expect(join()).toHaveAccessibleName("In the call in another tab");
    expect(join()).toHaveTextContent("In the call in another tab");
    expect(join()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("p2p-group-call-in-call").textContent).toContain("In the call: ⁨Ana⁩");
    await user.click(join());
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(joinedWith()).toEqual([]);

    // That tab left: Join call here.
    again({ occupants: people(2), elsewhere: false });
    expect(join()).toHaveAccessibleName("Join call (2)");
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    // In the call here, whatever another tab says: this one keeps its call.
    again({ occupants: people(2), elsewhere: true });
    expect(join()).toHaveAttribute("data-call", "joined");
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(left).not.toHaveBeenCalled();
  });

  it("in the call from another tab, pressed: says where the call is and what to do, and Close puts the focus back", async () => {
    // Nobody else in it: no names to describe the button, so the notice is all a press gives.
    const { user } = button({ occupants: [], elsewhere: true });
    expect(join()).toHaveAttribute("data-call", "elsewhere");
    await user.click(join());
    const notice = screen.getByTestId("p2p-group-call-problem");
    expect(notice).toHaveTextContent("The call is on in another tab");
    expect(notice).toHaveTextContent("Go to that tab to use it, or leave the call there to join here.");
    expect(join()).toHaveAccessibleDescription(/The call is on in another tab/);
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    expect(joinedWith()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
    expect(join()).toHaveFocus();
    // Pressed again, the notice opens; and once more, it closes.
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-problem")).toBeInTheDocument();
    await user.click(join());
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
  });

  it("in the call from another tab, its notice open: that tab leaving the call closes it", async () => {
    const { user, again } = button({ occupants: people(2), elsewhere: true });
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("The call is on in another tab");
    // That tab left, as the notice asked: what it said is no longer true, and Join call is not described by it.
    again({ occupants: people(1), elsewhere: false });
    expect(join()).toHaveAccessibleName("Join call (1)");
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    expect(join()).not.toHaveAccessibleDescription(/another tab/);
  });
});

describe("one call at a time", () => {
  it("on another call, it asks to end that one first; a call answered later ends this one", async () => {
    const other = Symbol("1:1 call"), hangUp = vi.fn();
    setCallOn(other, hangUp);
    const { user } = button({ occupants: people(2) });
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-end-other")).toHaveTextContent("End your call?");
    expect(joinedWith()).toEqual([]);
    await user.click(screen.getByTestId("p2p-group-call-end-other-confirm"));
    expect(hangUp).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    await waitFor(() => expect(anyCallOn()).toBe(true));
    // "End and answer" in a chat
    act(() => { endOtherCalls(other); });
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(left).toHaveBeenCalledTimes(1);
    expect(lastAsk()[0]).toBe(false);
    expect(anyCallOn()).toBe(false);
  });

  it("Cancel keeps the other call and joins nothing", async () => {
    const other = Symbol("1:1 call"), hangUp = vi.fn();
    setCallOn(other, hangUp);
    const { user } = button();
    await user.click(join());
    await user.click(screen.getByTestId("p2p-group-call-end-other-cancel"));
    expect(screen.queryByTestId("p2p-group-call-end-other")).toBeNull();
    expect(hangUp).not.toHaveBeenCalled();
    expect(joinedWith()).toEqual([]);
    setCallOn(other, null);
  });
});

describe("Hide my IP from contacts", () => {
  it.each([
    ["no ICE server", []],
    ["only a STUN server", [{ urls: "stun:stun.ghostly.test:3478" }]],
    ["a TURN server without its credential", [{ urls: "turn:turn.ghostly.test:3478", username: "ghost" }]],
    // Saved before an @ was refused: a browser refuses every connection with it ("long deprecated user@host syntax").
    ["only a TURN server with a user and password in its address", [{ urls: "turn:ghost:secret@turn.ghostly.test:3478", username: "ghost", credential: "secret" }]],
  ] as const)("with %s set, Join call is off and says how to add one, or to turn it off", async (_, iceServers) => {
    settings({ relayOnly: true, iceServers: [...iceServers] });
    const { user } = button({ occupants: people(2) });
    expect(join()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("p2p-group-call-info")).toBeInTheDocument();
    await user.click(join());
    const problem = screen.getByTestId("p2p-group-call-problem");
    expect(problem).toHaveTextContent("Can't join while Hide my IP is on");
    expect(problem).toHaveTextContent("Add one in Settings, Network, or turn Hide my IP off.");
    expect(join()).toHaveAccessibleDescription(expect.stringContaining("Settings, Network"));
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    // The ⓘ closes it.
    await user.click(screen.getByTestId("p2p-group-call-info"));
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
    expect(joinedWith()).toEqual([]);
    expect(screen.queryByTestId("group-call")).toBeNull();
  });

  it("with a TURN server set, joins through the profile's TURN servers alone", async () => {
    settings({ relayOnly: true, iceServers: [{ urls: "stun:stun.ghostly.test:3478" }, { urls: "turn:ghost:secret@turn.ghostly.test:3478", username: "ghost", credential: "secret" }, TURN] });
    const { user } = button({ occupants: people(1) });
    expect(join()).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByTestId("p2p-group-call-info")).toBeNull();
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(lastJoin()).toEqual({ relayOnly: true, iceServers: [{ urls: ["turn:turn.ghostly.test:3478"], username: "ghost", credential: "secret" }], takenOut: expect.any(Function) });
  });

  it("turned on during the call with no TURN server, the call is left at once and says why", async () => {
    settings({ relayOnly: false, iceServers: [] });
    const { user } = button();
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    settings({ relayOnly: true });
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(left).toHaveBeenCalledTimes(1);
    expect(lastAsk()[0]).toBe(false);
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("Can't join while Hide my IP is on");
    // A TURN server added: it joins again through it, with nothing kept from before.
    settings({ iceServers: [TURN] });
    await user.click(join());
    expect(lastJoin()).toEqual({ relayOnly: true, iceServers: [{ urls: ["turn:turn.ghostly.test:3478"], username: "ghost", credential: "secret" }], takenOut: expect.any(Function) });
  });

  it("turned on during a call joined without it, with a TURN server set, the call is left at once and says why", async () => {
    settings({ relayOnly: false, iceServers: [TURN] });
    const { user } = button({ occupants: people(2) });
    await user.click(join());
    expect(lastJoin()!.relayOnly).toBe(false);
    settings({ relayOnly: true });
    // Its direct connections are not kept: the call is left, as a 1:1 call ends.
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(left).toHaveBeenCalledTimes(1);
    expect(lastAsk()[0]).toBe(false);
    const problem = screen.getByTestId("p2p-group-call-problem");
    expect(problem).toHaveTextContent("You left the call: Hide my IP is on");
    expect(problem).toHaveTextContent("Join again: it goes through your TURN server.");
    // Joined again, through the TURN server alone.
    await user.click(screen.getByTestId("p2p-group-call-retry"));
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(lastJoin()).toEqual({ relayOnly: true, iceServers: [{ urls: ["turn:turn.ghostly.test:3478"], username: "ghost", credential: "secret" }], takenOut: expect.any(Function) });
    expect(left).toHaveBeenCalledTimes(1);
  });

  it("joined with it on, the call stays on as the settings move without turning it off", async () => {
    settings({ relayOnly: true, iceServers: [TURN] });
    const { user, again } = button({ occupants: people(2) });
    await user.click(join());
    settings({ iceServers: [TURN, { urls: "turn:turn2.ghostly.test:3478", username: "ghost", credential: "secret" }] });
    again({ occupants: people(3) });
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    expect(left).not.toHaveBeenCalled();
    expect(lastAsk()[0]).toBe(true);
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
  });
});

describe("the call's window", () => {
  it("opens on joining; pressed again from its small window, it opens whole without joining again; Leave call leaves", async () => {
    const { user } = button({ occupants: people(2) });
    await user.click(join());
    const view = screen.getByTestId("group-call");
    expect(view).toHaveAttribute("role", "dialog");
    expect(view).toHaveAccessibleName("Friends");
    await waitFor(() => expect(anyCallOn()).toBe(true));
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    expect(join()).toHaveAttribute("data-call", "joined");
    await user.click(join());
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "false");
    expect(left).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("group-call-leave"));
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(left).toHaveBeenCalledTimes(1);
    expect(lastAsk()[0]).toBe(false);
    expect(anyCallOn()).toBe(false);
    expect(join()).toHaveAccessibleName("Join call (2)");
  });

  it("its ⓘ says everyone's devices link directly, not that the call goes through a node", async () => {
    const { user } = button({ occupants: people(2) });
    await user.click(join());
    await user.click(screen.getByTestId("group-call-info"));
    const info = screen.getByTestId("group-call-info-text");
    expect(info).toHaveTextContent("Everyone's devices link directly");
    expect(info).toHaveTextContent("Up to 8 people.");
    expect(info).not.toHaveTextContent(/node|muted/);
  });

  it("rides in its small window while the group is off screen, back to the group from it", async () => {
    const back = vi.fn();
    const { user, again } = button({ onReturnToChat: back });
    await user.click(join());
    again({ pinned: true });
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("a call that could not connect closes and says so, with Try again; one that ended closes", async () => {
    const { user, again } = button();
    await user.click(join());
    status = "failed";
    again({});
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("The call couldn't connect");
    // With the next step a 1:1 call's note gives: a TURN server gets it through.
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("A TURN server gets them through.");
    status = "connected";
    await user.click(screen.getByTestId("p2p-group-call-retry"));
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    status = "left";
    again({});
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
  });

  it("a call that could not connect through the profile's TURN server says to check it, not to add one", async () => {
    settings({ relayOnly: false, iceServers: [TURN] });
    const { user, again } = button();
    await user.click(join());
    status = "failed";
    again({});
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("The call couldn't connect");
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("It didn't get through your TURN server either.");
    settings({ iceServers: [] });
  });

  it("this profile out of the group during the call: it is left, and not joined again", async () => {
    const { user, again } = button();
    await user.click(join());
    again({ group: group({ status: "left" } as Partial<GroupView>) });
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(left).toHaveBeenCalledTimes(1);
    const joins = joinedWith().length;
    await user.click(join());
    expect(joinedWith()).toHaveLength(joins);
    expect(join()).toHaveAttribute("aria-disabled", "true");
  });

  it("a profile out of the group gets a button that is off and joins nothing", async () => {
    const { user } = button({ group: group({ status: "left" } as Partial<GroupView>), occupants: people(2) });
    expect(join()).toHaveAttribute("aria-disabled", "true");
    await user.click(join());
    expect(joinedWith()).toEqual([]);
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
  });
});

describe("its words", () => {
  const KEYS = ["calls.group.start", "calls.group.join", "calls.group.noRelay", "calls.group.endOtherTitle", "calls.group.endOtherBody", "calls.group.endAndJoin", "calls.group.retry",
    "calls.group.p2p.joinCount", "calls.group.p2p.full", "calls.group.p2p.fullInfo", "calls.group.p2p.inCallNames", "calls.group.p2p.info", "calls.group.p2p.noTurnInfo", "calls.group.p2p.otherTab",
    "calls.group.p2p.relayOnlyNow", "calls.group.p2p.relayOnlyNowNext", "calls.noPath"];

  it.each(LANGUAGES)("%s has every one", (language) => {
    expect(KEYS.filter((k) => !lookup(language, k)?.trim())).toEqual([]);
  });

  it("in Arabic, the count and the cap in their place", () => {
    const { again } = button({ occupants: people(3) }, { language: "ar" });
    expect(join()).toHaveAccessibleName("الانضمام إلى المكالمة (3)");
    again({ occupants: people(8) });
    expect(join()).toHaveAccessibleName("المكالمة ممتلئة (8/8)");
  });
});
