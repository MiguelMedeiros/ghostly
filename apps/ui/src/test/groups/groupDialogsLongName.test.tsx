import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { LeaveGroupDialog } from "../../components/LeaveGroupDialog";
import { MakeAdminDialog } from "../../components/MakeAdminDialog";
import { RemoveMemberDialog } from "../../components/RemoveMemberDialog";
import { groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.leave, groups.admin-change, groups.remove-member

/*
 * A member's nickname is up to 64 characters, and can be one word. The group's questions that name a member break it at
 * the dialog's side: Leave's line about the next admin did not, so on a 375 px phone the name and the words after it ran
 * 111 px past the dialog (595 px at a doubled text size), cut at its edge, and the dialog scrolled sideways.
 * happy-dom lays nothing out: each text holding the name must sit in a box that breaks words (`break-words`).
 */

const LONG = "Maximiliano".repeat(5) + "Abcdefghi";
const ME = "me".padEnd(52, "y"), OTHER = "other".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });

/** The elements in the open dialog whose own text holds the long name and no box up to the dialog breaks words. */
function unbroken(testId: string): string[] {
  const dialog = screen.getByTestId(testId);
  const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT);
  const out: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.includes(LONG)) continue;
    let box = node.parentElement;
    while (box && box !== dialog && !box.classList.contains("break-words")) box = box.parentElement;
    if (!box?.classList.contains("break-words")) out.push(node.parentElement!.closest("[data-testid]")?.getAttribute("data-testid") ?? node.parentElement!.tagName);
  }
  return out;
}

describe("a member named with one 64-character word", () => {
  it("breaks in Leave's line about the next admin, with the group's link said too", () => {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, name: "Club", entryLink: "https://example.invalid/g", members: [member({ key: ME, me: true, role: "admin" }), member({ key: OTHER, nick: LONG })] });
    renderApp(<LeaveGroupDialog group={group} onClose={() => {}} onConfirm={async () => {}} />);
    expect(screen.getByTestId("group-leave-successor")).toHaveTextContent(LONG);
    expect(unbroken("group-leave-dialog")).toEqual([]);
  });

  it("breaks in Hand over admin's question, with my pending invitations to them", () => {
    renderApp(<MakeAdminDialog name={LONG} linkEnds invited={[LONG]} onClose={() => {}} onConfirm={() => {}} />);
    expect(unbroken("group-make-admin-dialog")).toEqual([]);
  });

  it("breaks in Remove's question", () => {
    renderApp(<RemoveMemberDialog name={LONG} linkOn onClose={() => {}} onConfirm={() => {}} />);
    expect(unbroken("group-remove-dialog")).toEqual([]);
  });
});
