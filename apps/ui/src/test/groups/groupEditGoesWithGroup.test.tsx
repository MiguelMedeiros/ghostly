import { act, screen, within } from "@testing-library/react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { forgetGroupLocal } from "../../lib/groups";
import { keepEdit, keptEdit } from "../../lib/keptEdits";
import { deleteSession } from "../../lib/storage";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.edit, groups.leave

/*
 * The edit open in a group's composer is kept while the page is away (lib/keptEdits.ts), as its reply and its draft
 * are. Once the group is gone here (left, forgotten), it goes with them: the group joined again by its link (a
 * community's id, or a private group's re-invitation) opened with the old edit's bar over its composer, and Send
 * replaced that message's text.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = (): GroupView => groupView({ status: "active", epoch: 1, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice", role: "admin" })] });
const MINE = `${ME}:1:0`;
const mine: StoredMessage = { linkId: "group:group-1", id: MINE, text: "heron note 8812", sender: "me", timestamp: 1_700_000_001_000, via: "datalink" };

function Go() {
  const navigate = useNavigate();
  return <><button onClick={() => navigate("/")}>away</button><button onClick={() => navigate("/group/group-1")}>back</button></>;
}
const go = async (name: string) => { await act(async () => screen.getByRole("button", { name }).click()); await act(() => new Promise(resolve => setTimeout(resolve))); };
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);

describe("a group's open edit, the group gone here", () => {
  it("is not open again over the group joined again", async () => {
    fakeEngine.on("groupMessages", () => [mine]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [group()] });
    const { user } = renderApp(<><Go /><Routes>
      <Route path="/" element={<p>Chat list</p>} />
      <Route path="/group/:groupId" element={<GroupChat />} />
    </Routes></>, { route: "/group/group-1" });
    await screen.findByText("heron note 8812");
    await user.click(within(row(MINE)!).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-edit"));
    expect(screen.getByTestId("composer-edit")).toBeInTheDocument();

    // Left from elsewhere (the chat list, another device): what the page keeps of it goes, as GroupChat's own Leave does.
    await go("away");
    forgetGroupLocal("group-1");
    expect(keptEdit("group:group-1")).toBeNull();

    // Joined again: the same id, and my old message back in its history.
    await go("back");
    await screen.findByText("heron note 8812");
    expect(screen.queryByTestId("composer-edit")).not.toBeInTheDocument();
  });

  it("goes with a 1:1 chat deleted here", () => {
    keepEdit("zebra", { id: "m1" });
    deleteSession("zebra");
    expect(keptEdit("zebra")).toBeNull();
  });
});
