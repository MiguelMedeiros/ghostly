import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.remove-member, groups.hubs, app.mobile-layout

/*
 * The members list held its rows in a box of its own, 14rem tall, inside the dialog that scrolls too. An admin's row
 * carries Hand over admin and Remove (and past 16 members a hub choice): 97 to 182 px on a phone, 85 to 101 px on a
 * desktop, so the box showed one or two members at a time, and a swipe scrolled the box and the dialog in turn. A
 * private group has 32 members at most: they go in the dialog's own scroll. A community's list (up to 256) stays a box.
 */
const ME = "me".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const many = (n: number) => Array.from({ length: n }, (_, i) => member({ key: `m${i}`.padEnd(52, "x"), nick: `Member ${i}` }));
/** The list's own height cap or scroll, from its classes (Tailwind's `max-h-*`, `overflow-*`). */
const ownScroll = () => [...screen.getByTestId("group-member-list").classList].filter(c => /^(max-h-|overflow-)/.test(c));

describe("the members list scrolls with its dialog", () => {
  it.each([
    ["a private group of 6", 5, undefined],
    ["a private group past 16 members, with its hub choices", 19, { hub: false }],
  ] as const)("in %s, with no box of its own", (_, others, hubs) => {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, hubs, members: [member({ key: ME, me: true, role: "admin" }), ...many(others)] });
    fakeEngine.update({ groups: [group] });
    renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    expect(screen.getAllByTestId("group-member")).toHaveLength(others + 1);
    expect(ownScroll()).toEqual([]);
    // Still where the focus goes when what had it goes away.
    expect(screen.getByTestId("group-member-list")).toHaveAttribute("tabindex", "-1");
  });

  it("in a community, in a box of its own", () => {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, profile: "community", members: [member({ key: ME, me: true, role: "admin" }), ...many(40)] });
    fakeEngine.update({ groups: [group] });
    renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    expect(ownScroll()).toEqual(["max-h-56", "overflow-y-auto"]);
  });
});
