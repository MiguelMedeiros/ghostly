// covers: calls.group.p2p
import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anyCallOn, endOtherCalls } from "@ghostly/react";
import type { GroupView } from "@ghostly/browser/shared/types";
import { P2PGroupCallButton, type P2PGroupCallButtonProps, type P2PGroupCallOptions } from "../../components/P2PGroupCallButton";
import type { GroupCall, GroupCallStatus } from "../../hooks/useGroupCall";
import { groupView } from "../fakeEngine";
import { LANGUAGES, lookup } from "../i18n/locales";
import { renderApp } from "../render";

/**
 * A private group on hubs (past 16 members, WISP 902 § Hubs): a member keeps edges with its hubs alone and a call
 * without a node goes on edges only (WISP 603), so two members that are not hubs never see each other in it. The
 * call button is off there and says why, for a hub too, until hubs carry the call; a call this side is in when the
 * group moves onto hubs ends and says why (the engine says its leave and refuses it from then on).
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y");
const key = (name: string) => name.toLowerCase().padEnd(52, "k");
const people = (n: number) => ["Ana", "Bo", "Cy"].slice(0, n).map((name) => ({ key: key(name), name }));
const group = (patch: Partial<GroupView> = {}) => groupView({ id: "mesh-hubs", name: "Big friends", status: "active", epoch: 1, members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }], ...patch } as Partial<GroupView>);
const onHubs = (hub = false) => group({ hubs: { hub } });

const left = vi.fn(async () => {});
const made = new Map<GroupCallStatus, GroupCall>();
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
const createCall = vi.fn((active: boolean, _options: P2PGroupCallOptions) => fakeCall(active ? "connected" : "idle"));
const joins = () => createCall.mock.calls.filter(([active]) => active).length;

function button(props: Partial<P2PGroupCallButtonProps> = {}, options: Parameters<typeof renderApp>[1] = {}) {
  const all: P2PGroupCallButtonProps = { group: group(), occupants: [], createCall, ...props };
  const view = renderApp(<P2PGroupCallButton {...all} />, options);
  return { ...view, again: (more: Partial<P2PGroupCallButtonProps>) => view.rerender(<P2PGroupCallButton {...all} {...more} />) };
}
const join = () => screen.getByTestId("p2p-group-call-join");

beforeEach(() => {
  made.clear();
  createCall.mockClear();
  left.mockClear();
});

afterEach(() => {
  endOtherCalls(Symbol("none"));
  localStorage.removeItem("ghostly_group_call_mini");
});

describe("a private group on hubs", () => {
  it("nobody in the call: Start call is off, and pressed it says why without joining", async () => {
    const { user } = button({ group: onHubs() });
    expect(join()).toHaveAccessibleName("Start call");
    expect(join()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("p2p-group-call-info")).toBeInTheDocument();
    await user.click(join());
    const problem = screen.getByTestId("p2p-group-call-problem");
    expect(problem).toHaveTextContent("Calls aren't available in this group yet");
    expect(problem).toHaveTextContent("Hubs don't carry calls yet.");
    expect(join()).toHaveAccessibleDescription(expect.stringContaining("only to the group's hubs"));
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    await user.click(screen.getByTestId("p2p-group-call-info"));
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
    expect(joins()).toBe(0);
    expect(screen.queryByTestId("group-call")).toBeNull();
  });

  it("someone in the call through a hub: it still says who, and joins nothing", async () => {
    const { user } = button({ group: onHubs(), occupants: people(2) });
    expect(join()).toHaveAccessibleName("Join call (2)");
    expect(join()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("p2p-group-call-in-call").textContent).toContain("Ana");
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("Calls aren't available in this group yet");
    expect(joins()).toBe(0);
  });

  it("on a hub too: the others it links to would still not see each other", async () => {
    const { user } = button({ group: onHubs(true), occupants: people(1) });
    expect(join()).toHaveAttribute("aria-disabled", "true");
    await user.click(join());
    expect(joins()).toBe(0);
  });

  it("a call this side is in when the group moves onto hubs ends, says why, and is not joined again; the focus goes back to its button", async () => {
    const { user, again } = button({ occupants: people(1) });
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    await waitFor(() => expect(anyCallOn()).toBe(true));
    // The focus in the call (its Leave button) when the call goes by itself.
    screen.getByTestId("group-call-leave").focus();
    again({ group: onHubs() });
    expect(left).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("group-call")).toBeNull();
    const problem = screen.getByTestId("p2p-group-call-problem");
    expect(problem).toHaveTextContent("Call ended: this group is past 16 members now");
    expect(problem).toHaveTextContent("Hubs don't carry calls yet.");
    expect(screen.queryByTestId("p2p-group-call-retry")).toBeNull();
    expect(document.activeElement).toBe(join());
    expect(join()).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(anyCallOn()).toBe(false));
    const before = joins();
    await user.click(join());
    expect(joins()).toBe(before);
  });

  it("the engine refusing this side for hubs ends the call with the same words", async () => {
    const { user } = button({ occupants: people(1) });
    await user.click(join());
    const options = createCall.mock.calls[createCall.mock.calls.length - 1][1];
    act(() => options.takenOut("hubs"));
    expect(left).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("Call ended: this group is past 16 members now");
  });

  it("back to a full mesh (no hub any more), Start call starts it again", async () => {
    const { user, again } = button({ group: onHubs() });
    expect(join()).toHaveAttribute("aria-disabled", "true");
    again({ group: group() });
    expect(join()).not.toHaveAttribute("aria-disabled");
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("a community, whose hubs pass its call on, calls as before", async () => {
    const { user } = button({ group: group({ community: { hub: false, hubs: 2, connected: 2 } } as Partial<GroupView>) });
    expect(join()).not.toHaveAttribute("aria-disabled");
    await user.click(join());
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });
});

describe("its words", () => {
  it.each(LANGUAGES)("%s has them", (language) => {
    expect(["calls.group.p2p.hubs", "calls.group.p2p.hubsEnded", "calls.group.p2p.hubsInfo"].filter((k) => !lookup(language, k)?.trim())).toEqual([]);
  });

  it("in Arabic", async () => {
    const { user, again } = button({ group: onHubs() }, { language: "ar" });
    await user.click(join());
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("المكالمات غير متاحة في هذه المجموعة بعد");
    // Back on the full mesh and in the call; the group moves onto hubs again: the call ends, saying why.
    again({ group: group() });
    await user.click(join());
    again({ group: onHubs() });
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent("انتهت المكالمة: تجاوزت هذه المجموعة الآن 16 عضوًا");
  });
});
