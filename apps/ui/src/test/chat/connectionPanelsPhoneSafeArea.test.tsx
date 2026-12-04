import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupView } from "@ghostly/browser/shared/types";
import { ChatConnection } from "../../components/ChatConnection";
import { GroupCallButton } from "../../components/GroupCallButton";
import { GroupConnection } from "../../components/GroupConnection";
import * as groupCallSupport from "../../hooks/useGroupCallSupport";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, transport.indicator, groups.connection, calls.group

afterEach(() => {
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
      "max-h-[min(70dvh,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)))]",
    );
    expect(chatDialog).not.toHaveClass("max-md:inset-x-2", "max-h-[70dvh]");

    await user.click(screen.getByTestId("group-connection-options"));
    const groupDialog = screen.getByRole("dialog", { name: "Group connection" });
    expect(groupDialog).toHaveClass(
      "max-md:left-[max(0.5rem,env(safe-area-inset-left))]",
      "max-md:right-[max(0.5rem,env(safe-area-inset-right))]",
      "max-h-[min(70dvh,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)))]",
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
});
