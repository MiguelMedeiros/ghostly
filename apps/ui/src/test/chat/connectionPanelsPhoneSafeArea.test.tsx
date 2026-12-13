import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupView } from "@ghostly/browser/shared/types";
import { ChatConnection } from "../../components/ChatConnection";
import { GroupCallButton } from "../../components/GroupCallButton";
import { GroupConnection } from "../../components/GroupConnection";
import * as floatingBox from "../../hooks/useFloatingBox";
import * as groupCallSupport from "../../hooks/useGroupCallSupport";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.responsive, transport.indicator, groups.connection, calls.group

afterEach(() => {
  Reflect.deleteProperty(window, "visualViewport");
  vi.restoreAllMocks();
});

const group: GroupView = {
  id: "g1",
  name: "Team",
  profile: "mesh",
  status: "active",
  isAdmin: true,
  createdAt: 1,
  call: { sfu: "https://sfu.example.test" },
  members: [
    { key: "me", nick: "Ana", role: "admin", me: true, online: true, missing: 0 },
    { key: "peer", nick: "Bob", role: "member", me: false, online: true, missing: 0, edge: { linkId: "l1", state: "open", transport: "webrtc/1", lastSeenAt: 1 } },
  ],
  invited: [],
  memberLinks: {},
  lastMessageAt: 1,
  canSend: true,
};

describe("phone header connection and call popovers safe-area bounds", () => {
  it("pads ChatConnection, GroupConnection, and GroupCallButton popovers with physical safe-area left/right and bottom bounds", async () => {
    fakeEngine.update({
      links: [linkView({ id: "l1", peerPubKeyZ32: "peer", profile: "paired-chat/1", dataLink: "open", peerOnline: true })],
    });
    vi.spyOn(groupCallSupport, "useGroupCallSupport").mockReturnValue({ supported: false, reason: "Unsupported browser" });

    const { user } = renderApp(
      <>
        <ChatConnection peerKey="peer" contact="Bob" status="paired" phone />
        <GroupConnection group={group} />
        <GroupCallButton group={group} />
      </>,
    );

    const chatDialog = screen.getByRole("dialog", { name: "Connection options" });
    expect(chatDialog).toHaveClass(
      "max-md:left-[max(0.5rem,env(safe-area-inset-left))]",
      "max-md:right-[max(0.5rem,env(safe-area-inset-right))]",
      "max-h-[min(70dvh,var(--panel-room,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))))]",
    );
    expect(chatDialog).not.toHaveClass("max-md:inset-x-2", "max-h-[70dvh]");

    await user.click(screen.getByTestId("group-connection-options"));
    const groupDialog = screen.getByRole("dialog", { name: "Group connection" });
    expect(groupDialog).toHaveClass(
      "max-md:left-[max(0.5rem,env(safe-area-inset-left))]",
      "max-md:right-[max(0.5rem,env(safe-area-inset-right))]",
      "max-h-[min(70dvh,var(--panel-room,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))))]",
    );
    expect(groupDialog).not.toHaveClass("max-md:inset-x-2", "max-h-[70dvh]");

    await user.click(screen.getByTestId("group-call-unsupported-info"));
    const callProblem = screen.getByTestId("group-call-problem");
    expect(callProblem).toHaveClass(
      "max-md:left-[max(0.5rem,env(safe-area-inset-left))]",
      "max-md:right-[max(0.5rem,env(safe-area-inset-right))]",
      "max-h-[calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))]",
      "overflow-y-auto",
    );
    expect(callProblem).not.toHaveClass("max-md:inset-x-2");
  });

  it("caps open ChatConnection and GroupConnection panels above visualViewport keyboard and uses touch: 44px targets", async () => {
    class FakeVisualViewport extends EventTarget {
      width = 844;
      height = 390;
    }
    const vv = new FakeVisualViewport();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 390 });
    vi.spyOn(floatingBox, "safeAreaInsets").mockReturnValue({ top: 24, right: 62, bottom: 21, left: 47 });

    const downGroup: GroupView = {
      ...group,
      members: [
        group.members[0],
        { key: "peer", nick: "Bob", role: "member", me: false, online: false, missing: 0, edge: { linkId: "l1", state: "error", error: "closed", lastSeenAt: 1 } },
      ],
    };
    fakeEngine.update({
      links: [linkView({ id: "l1", peerPubKeyZ32: "peer", profile: "paired-chat/1", dataLink: "idle", peerOnline: false })],
    });

    const { user } = renderApp(
      <>
        <ChatConnection peerKey="peer" contact="Bob" myKey="mykey123" status="paired" />
        <GroupConnection group={downGroup} />
      </>,
    );

    expect(screen.getByTestId("connection-options")).toHaveClass("touch:h-[44px]", "touch:w-[44px]");
    expect(screen.getByTestId("group-connection-options")).toHaveClass("touch:h-[44px]", "touch:w-[44px]");

    await user.click(screen.getByTestId("connection-options"));
    const chatDialog = screen.getByRole("dialog", { name: "Connection options" });
    chatDialog.getBoundingClientRect = () => ({ top: 58, bottom: 330, left: 350, right: 670, width: 320, height: 272, x: 350, y: 58, toJSON() {} });
    expect(screen.getByTestId("connection-details-summary")).toHaveClass("touch:min-h-[44px]", "touch:min-w-[44px]");
    expect(screen.getByTestId("connection-key-you")).toHaveClass("touch:min-h-[44px]", "touch:min-w-[44px]");

    // Keyboard opens (200px -> visualViewport.height = 190px, covering the 21px bottom safe area): 190 - 58 - 8 = 124px.
    vv.height = 190;
    act(() => { vv.dispatchEvent(new Event("resize")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(chatDialog.style.getPropertyValue("--panel-room")).toBe("124px");

    // Keyboard closes (390px -> 21px bottom safe area uncovered): 390 - 21 - 58 - 8 = 303px.
    vv.height = 390;
    act(() => { vv.dispatchEvent(new Event("resize")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(chatDialog.style.getPropertyValue("--panel-room")).toBe("303px");

    await user.click(screen.getByTestId("group-connection-options"));
    const groupDialog = screen.getByRole("dialog", { name: "Group connection" });
    expect(screen.getByTestId("group-connection-reconnect")).toHaveClass("touch:min-h-11");
    groupDialog.getBoundingClientRect = () => ({ top: 53, bottom: 240, left: 352, right: 688, width: 336, height: 187, x: 352, y: 53, toJSON() {} });
    vv.height = 190;
    act(() => { vv.dispatchEvent(new Event("resize")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(groupDialog.style.getPropertyValue("--panel-room")).toBe("129px");
  });
});
