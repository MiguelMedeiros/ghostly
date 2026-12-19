// covers: calls.group
import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOtherCalls } from "@ghostly/react";
import type { GroupView } from "@ghostly/browser/shared/types";
import { P2PGroupCallButton, type P2PGroupCallOptions, type P2PGroupCallOut } from "../../components/P2PGroupCallButton";
import type { GroupCall } from "../../hooks/useGroupCall";
import { groupView } from "../fakeEngine";
import { renderApp } from "../render";

/**
 * The engine taking this side out of a P2P group call (WISP 603: full, in the call in another tab, or the join refused)
 * closes the call's window and says why under the button. A screen reader hears it: the words land in a live region
 * that was there before them (one inserted with its words is not read by many readers), and its Close and Try again
 * are not read with them.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y");
const group = groupView({ id: "mesh-1", name: "Friends", status: "active", epoch: 1, members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }] } as Partial<GroupView>);
const call: GroupCall = {
  participants: [], activeSpeaker: null, status: "connected", reconnecting: false, error: null, removedByAdmin: false, joinedElsewhere: false, joinAsking: false, micTrack: null,
  local: { identity: ME, name: "Me", mic: true, camera: false, screen: false, speaking: false, tracks: {} },
  toggleMic: async () => {}, toggleCamera: async () => {}, toggleScreen: async () => {}, switchMicrophone: async () => {}, switchCamera: async () => {}, leave: async () => {},
};
const idle: GroupCall = { ...call, status: "idle" };
const createCall = vi.fn((active: boolean, _options: P2PGroupCallOptions) => (active ? call : idle));
const lastJoin = () => createCall.mock.calls.filter(([active]) => active).map(([, options]) => options).pop()!;
const LIVE = "[role=status], [role=alert], [role=log], [aria-live]";

beforeEach(() => createCall.mockClear());
afterEach(() => endOtherCalls(Symbol("none")));

describe("taken out of the call, the reason is read out", () => {
  it.each<[P2PGroupCallOut, string, string]>([
    ["full", "Call is full (8/8)", "Try again when someone leaves."],
    ["elsewhere", "The call is on in another tab", ""],
    ["refused", "Couldn't join the call", "This device wasn't let into the call just now. Try again in a moment."],
  ])("%s: into a live region that was there, empty, before it", async (why, title, next) => {
    const { user, container } = renderApp(<P2PGroupCallButton group={group} occupants={[]} createCall={createCall} />);
    await user.click(screen.getByTestId("p2p-group-call-join"));
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
    const before = [...container.querySelectorAll<HTMLElement>(LIVE)];
    expect(before.length).toBeGreaterThan(0);
    for (const region of before) expect(region.textContent).toBe("");

    act(() => lastJoin().takenOut(why));
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());

    const said = screen.getByTestId("p2p-group-call-problem-notice-title");
    expect(said).toHaveTextContent(title);
    const region = said.closest<HTMLElement>(LIVE);
    expect(region).not.toBeNull();
    expect(before).toContain(region);
    // Polite, as the notice is a warning, not an error: it does not cut in on what the reader is saying.
    expect(region!.getAttribute("aria-live") ?? (region!.getAttribute("role") === "status" ? "polite" : "assertive")).toBe("polite");
    expect(region).toHaveTextContent(title);
    if (next) expect(region).toHaveTextContent(next);
    expect(region!.querySelector("button:not([aria-expanded])")).toBeNull();
    expect(screen.getByTestId("p2p-group-call-problem")).toHaveTextContent(title);
  });

  it("closed, the region stays, empty, for the next one", async () => {
    const { user, container } = renderApp(<P2PGroupCallButton group={group} occupants={[]} createCall={createCall} />);
    await user.click(screen.getByTestId("p2p-group-call-join"));
    act(() => lastJoin().takenOut("full"));
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    const region = screen.getByTestId("p2p-group-call-problem-notice-title").closest<HTMLElement>(LIVE)!;
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("p2p-group-call-problem")).toBeNull();
    expect(container.contains(region)).toBe(true);
    expect(region.textContent).toBe("");
    expect(screen.getByTestId("p2p-group-call-join")).not.toHaveAttribute("aria-describedby");
  });
});
