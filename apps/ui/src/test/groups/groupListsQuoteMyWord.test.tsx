import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupEdgeView, GroupMemberView } from "@ghostly/browser/shared/types";
import { GroupConnection } from "../../components/GroupConnection";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { GroupPaymentComposer } from "../../components/GroupPaymentComposer";
import { groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.remove-member, groups.connection

/*
 * A member who calls themselves "You" (or Você, Tú…) is named in quotes in every list of a group's members, as their
 * messages and the admin's lines are: the Members list showed a second "You" row under mine (with the admin badge when
 * they were the admin), and the connection panel and Pay's list named them as if they were me.
 */

const ME = "me".padEnd(52, "y"), YOU = "you".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const edge = (linkId: string): GroupEdgeView => ({ linkId, state: "open", transport: "webrtc/1", lastSeenAt: Date.now() });
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const roster = (nick: string) => [member({ key: ME, me: true }), member({ key: YOU, nick, role: "admin", edge: edge("edge-you") }), member({ key: BOB, nick: "Bob", edge: edge("edge-bob") })];

const LANGUAGES = [{ language: "en", nick: "You", mine: "You" }, { language: "pt", nick: "Você", mine: "Você" }] as const;

describe.each(LANGUAGES)("in $language, a member named $nick", ({ language, nick, mine }) => {
  const group = () => groupView({ status: "active", epoch: 1, myKey: ME, members: roster(nick) });
  const named = (rows: HTMLElement[]) => rows.map(row => row.querySelector("[dir=auto]")!.textContent);

  it("is quoted in the Members list, mine is not", () => {
    const view = renderApp(<GroupMembersDialog group={group()} onClose={() => {}} />, { language });
    act(() => view.engine.update({ groups: [group()] }));
    const names = Object.fromEntries(screen.getAllByTestId("group-member").map(row => [row.dataset.key, row.querySelector("[data-testid=group-member-name]")!.textContent]));
    expect(names).toEqual({ [ME]: mine, [YOU]: `“${nick}”`, [BOB]: "Bob" });
  });

  it("is quoted in the connection panel", async () => {
    const view = renderApp(<GroupConnection group={group()} />, { language });
    act(() => view.engine.update({ groups: [group()] }));
    await view.user.click(screen.getByTestId("group-connection-options"));
    expect(named(screen.getAllByTestId("group-connection-member"))).toEqual([`“${nick}”`, "Bob"]);
  });

  it("is quoted in Pay's list of members", () => {
    const view = renderApp(<GroupPaymentComposer group={group()} onClose={() => {}} />, { language });
    act(() => view.engine.update({ groups: [group()] }));
    expect(named(screen.getAllByTestId("group-pay-recipient"))).toEqual([`“${nick}”`, "Bob"]);
  });
});
