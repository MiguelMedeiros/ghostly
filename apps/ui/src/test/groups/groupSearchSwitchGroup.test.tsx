import { act, fireEvent, screen } from "@testing-library/react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { SEARCH_DEBOUNCE_MS } from "../../hooks/useChatSearch";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.search

/*
 * A group's page stays mounted from one group to the next. Words that found nothing in one group, the search still open
 * as another group opens with a message matching them: the other group opened scrolled to that message and marked, the
 * search bar already gone (the render that drew it still had the old words). Now another group only closes the search.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = (id: string, name: string): GroupView => groupView({ id, name, status: "active", epoch: 1, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice", role: "admin" })] });
const HERON = "heron-1";
const heron: StoredMessage = { linkId: "group:group-2", id: HERON, text: "heron note 8812", sender: "peer", member: ALICE, timestamp: 1_700_000_001_000, via: "datalink" };
const plain: StoredMessage = { linkId: "group:group-1", id: "plain-1", text: "nothing here", sender: "peer", member: ALICE, timestamp: 1_700_000_001_000, via: "datalink" };

function Go() {
  const navigate = useNavigate();
  return <><button onClick={() => navigate("/group/group-1")}>one</button><button onClick={() => navigate("/group/group-2")}>two</button></>;
}
const go = async (name: string) => { await act(async () => screen.getByRole("button", { name }).click()); await act(() => new Promise(resolve => setTimeout(resolve))); };
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);

describe("a group's search that found nothing, another group opened", () => {
  it("does not open the other group on a message matching the old words", async () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { if (this instanceof HTMLElement && this.dataset.messageId) scrolled.push(this.dataset.messageId); });
    fakeEngine.on("groupMessages", ({ groupId }) => (groupId === "group-2" ? [heron] : [plain])).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [group("group-1", "One"), group("group-2", "Two")] });
    const { user } = renderApp(<><Go /><Routes>
      <Route path="/" element={<p>Chat list</p>} />
      <Route path="/group/:groupId" element={<GroupChat />} />
    </Routes></>, { route: "/group/group-2" });
    // Group 2's history read once, so it is there as soon as the page draws group 2 again.
    await screen.findByText("heron note 8812");

    await go("one");
    await screen.findByText("nothing here");
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("chat-search-open"));
    fireEvent.change(screen.getByTestId("chat-search-input"), { target: { value: "heron" } });
    await act(async () => { await new Promise(r => setTimeout(r, SEARCH_DEBOUNCE_MS + 20)); });
    expect(screen.getByTestId("chat-search-count")).toHaveTextContent("No results");

    await go("two");
    await screen.findByText("heron note 8812");
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(screen.queryByTestId("chat-search")).not.toBeInTheDocument();
    expect(row(HERON)).not.toHaveAttribute("data-reply-flash");
    expect(scrolled).not.toContain(HERON);
  });
});
