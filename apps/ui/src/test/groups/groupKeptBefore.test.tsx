// covers: groups.pins, groups.remove-member, groups.community.remove
import { screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Removed from a private group and invited back, I come in under a new member key: the members' edits and deletions
 * for everyone of what I kept from before go to the members of its epoch only, never to me. Those messages read as
 * they were (the engine says from which epoch on, `GroupView.keptBefore`): they take no pin here, and the line of my
 * return says they stay as I had them. A community's member let in again misses what changed while it was away.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const BEFORE = "before".padEnd(52, "y"), ME = "me".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = (patch: Partial<GroupView> = {}): GroupView => groupView({ status: "active", epoch: 6, myKey: ME, myFormerKeys: [BEFORE], keptBefore: 4,
  members: [member({ key: ME, me: true }), member({ key: BOB, nick: "Bob", role: "admin" })], ...patch });
let at = 1_700_000_000_000;
const text = (id: string, body: string, patch: Partial<StoredMessage> = {}): StoredMessage =>
  ({ linkId: "group:group-1", id, text: body, sender: "peer", member: BOB, timestamp: ++at, via: "datalink", ...patch });
const joinedAgain = (epoch: number): StoredMessage => ({ linkId: "group:group-1", id: `event:${epoch}:joined:${++at}`, text: "You joined again", sender: "peer", event: "joined", timestamp: at, via: "datalink" });

const kept = text(`${BOB}:2:0`, "heron plan 4410"), since = text(`${BOB}:5:0`, "heron plan 4411");

async function open(view: GroupView, rows: StoredMessage[]) {
  fakeEngine.on("groupMessages", () => rows).on("updateSettings", () => undefined);
  fakeEngine.update({ groups: [view] });
  const app = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
  await screen.findByText("You joined again.");
  return app;
}

async function menuOf(user: Awaited<ReturnType<typeof open>>["user"], row: StoredMessage) {
  await user.click(within(document.querySelector<HTMLElement>(`[data-message-id="${row.id}"]`)!).getByTestId("message-options"));
}

describe("a private group's messages kept from before I was invited back", () => {
  it("take no pin, while a message since does", async () => {
    const { user } = await open(group(), [kept, joinedAgain(4), since]);
    await menuOf(user, kept);
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-pin")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await menuOf(user, since);
    expect(screen.getByTestId("message-pin")).toBeInTheDocument();
  });

  it("are said under the line of my return to stay as I had them", async () => {
    await open(group(), [kept, joinedAgain(4), since]);
    const note = screen.getByTestId("group-kept-note");
    expect(note).toHaveTextContent("Messages from your earlier time in the group stay as you had them: edits and deletions made to them since don't reach you.");
    // Under that line, not one of the membership lines (their text stays theirs).
    expect(screen.getAllByTestId("group-event").map(l => l.textContent)).toEqual(["You joined again."]);
  });
});

describe("a community I was let into again", () => {
  it("says what I kept from before misses what changed while I was away, and its messages still take a pin", async () => {
    const { user } = await open(group({ profile: "community", isAdmin: true, myFormerKeys: undefined, keptBefore: undefined, members: [member({ key: ME, me: true, role: "admin" }), member({ key: BOB, nick: "Bob" })] }),
      [text(`${BOB}:2:${"a".repeat(16)}:0`, "heron plan 4410"), joinedAgain(4)]);
    expect(screen.getByTestId("group-kept-note")).toHaveTextContent("Messages from your earlier time in the group stay as you had them: changes made to them while you were away don't reach you.");
    await menuOf(user, { ...kept, id: `${BOB}:2:${"a".repeat(16)}:0` });
    expect(screen.getByTestId("message-pin")).toBeInTheDocument();
  });
});
