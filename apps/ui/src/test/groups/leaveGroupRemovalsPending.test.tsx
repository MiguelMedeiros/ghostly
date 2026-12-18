import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { LeaveGroupDialog } from "../../components/LeaveGroupDialog";
import { groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.leave, groups.forget

/*
 * A message I deleted for everyone and no member was told of yet (nobody was online) goes with the group's record when
 * I leave it, or delete it, which leaves it too: the members keep it. Leave and Delete say so, and stay on.
 */

const ME = "me".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: false, missing: 0, ...patch });
const members = [member({ key: ME, me: true, online: true }), member({ key: BOB, nick: "Bob" })];

describe("Leave group with my deletes for everyone not said yet", () => {
  it("says the members keep the message, and Leave stays on", () => {
    renderApp(<LeaveGroupDialog group={groupView({ status: "active", name: "Club", members, removalsPending: 1 })} onClose={() => {}} onConfirm={async () => {}} />);
    const dialog = screen.getByTestId("group-leave-dialog");
    expect(within(dialog).getByTestId("group-leave-removals")).toHaveTextContent("A message you deleted for everyone has not reached the members yet: if you leave now, they keep it.");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeEnabled();
  });

  it("counts them, in Delete too", () => {
    renderApp(<LeaveGroupDialog forget group={groupView({ status: "active", name: "Club", members, removalsPending: 3 })} onClose={() => {}} onConfirm={async () => {}} />);
    expect(screen.getByTestId("group-leave-removals")).toHaveTextContent("3 messages you deleted for everyone have not reached the members yet: if you leave now, they keep them.");
    expect(screen.getByTestId("group-leave-confirm")).toBeEnabled();
  });

  it("says nothing of them when every delete was said", () => {
    renderApp(<LeaveGroupDialog group={groupView({ status: "active", name: "Club", members })} onClose={() => {}} onConfirm={async () => {}} />);
    expect(screen.queryByTestId("group-leave-removals")).not.toBeInTheDocument();
  });

  it("says nothing of them when I am the last one in: no member is left to keep the message", () => {
    renderApp(<LeaveGroupDialog group={groupView({ status: "active", name: "Club", members: [members[0]], removalsPending: 2 })} onClose={() => {}} onConfirm={async () => {}} />);
    expect(screen.queryByTestId("group-leave-removals")).not.toBeInTheDocument();
  });
});
