// covers: groups.admin-change
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, LinkView } from "@ghostly/browser/shared/types";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { MakeAdminDialog } from "../../components/MakeAdminDialog";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Handing a private group's admin role over takes back my invitations nobody answered yet (engine groups.ts
 * `makeAdmin`: the new admin never sent them). The question says so before, naming them as the language lists people,
 * each name its own <bdi>, and saying it for one or for several as the language does; with none pending it says nothing.
 */

const BODY = "You will no longer be the admin. Only Bob can then rename the group, change its picture and link, invite or remove members, and give the role back.";
const dialog = () => screen.getByTestId("group-make-admin-dialog");
const body = () => dialog().querySelector("p")!;
const isolatedNames = () => [...body().querySelectorAll("bdi")].map((bdi) => bdi.textContent);

describe("the Make admin question names the invitations it takes back", () => {
  it("says nothing of invitations when none is pending", () => {
    renderApp(<MakeAdminDialog name="Bob" invited={[]} onClose={vi.fn()} onConfirm={vi.fn()} />);
    expect(dialog()).toHaveAccessibleDescription(BODY);
  });

  it("one invitation: said in the singular, the name isolated", () => {
    renderApp(<MakeAdminDialog name="Bob" invited={["Carol (work)"]} onClose={vi.fn()} onConfirm={vi.fn()} />);
    expect(dialog()).toHaveAccessibleDescription(`${BODY} Your invitation to Carol (work) is withdrawn. Bob can invite them again.`);
    expect(isolatedNames()).toEqual(["Bob", "Carol (work)", "Bob"]);
  });

  it("three invitations: said in the plural, listed as English lists people, each name isolated", () => {
    renderApp(<MakeAdminDialog name="Bob" invited={["Carol", "Dave", "Erin!"]} onClose={vi.fn()} onConfirm={vi.fn()} />);
    // The text, not the accessible description: jsdom's description puts a space after each <bdi>, before the comma.
    expect(body()).toHaveTextContent(`${BODY} Your invitations to Carol, Dave, and Erin! are withdrawn. Bob can invite them again.`);
    expect(isolatedNames()).toEqual(["Bob", "Carol", "Dave", "Erin!", "Bob"]);
  });

  it.each([
    [["Carol (work)"], "تُسحب دعوتك إلى Carol (work). يستطيع Bob إرسال دعوة جديدة."],
    [["Carol", "Dave"], "تُسحب الدعوتان اللتان أرسلتهما إلى Carol وDave. يستطيع Bob دعوتهما من جديد."],
    [["Carol", "Dave", "Erin!"], "تُسحب الدعوات التي أرسلتها إلى Carol وDave وErin!. يستطيع Bob دعوتهم من جديد."],
  ] as const)("in Arabic, %j: its own form for the count, the Latin names isolated", (invited, line) => {
    renderApp(<MakeAdminDialog name="Bob" invited={invited} onClose={vi.fn()} onConfirm={vi.fn()} />, { language: "ar" });
    expect(body()).toHaveTextContent(line);
    expect(isolatedNames()).toEqual(["Bob", ...invited, "Bob"]);
  });
});

describe("GroupMembersDialog hands the question the contacts still invited", () => {
  const ME = "me".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
  const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: false, missing: 0, ...patch });
  const members = [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: BOB, nick: "Bob", online: true })];
  const paired = (patch: Partial<LinkView>) => linkView({ profile: "paired-chat/1", groups: true, ...patch });
  const links = [paired({ id: "link-carol", label: "Carol" }), paired({ id: "link-dave", peerNick: "Dave" }), paired({ id: "link-erin", label: "Erin" })];

  async function ask(group: GroupView) {
    fakeEngine.update({ groups: [group], links });
    const { user } = renderApp(<GroupMembersDialog group={group} onClose={vi.fn()} />);
    const row = screen.getAllByTestId("group-member").find((r) => r.dataset.key === BOB)!;
    await user.click(within(row).getByTestId("group-make-admin"));
    return dialog();
  }

  it("names the invited contacts, not someone knocking with the link", async () => {
    const asked = await ask(groupView({ status: "active", isAdmin: true, members, invited: ["link-carol", "link-dave", "entry-session"] }));
    expect(asked).toHaveAccessibleDescription(`${BODY} Your invitations to Carol and Dave are withdrawn. Bob can invite them again.`);
  });

  it("says nothing of invitations when none is pending", async () => {
    const asked = await ask(groupView({ status: "active", isAdmin: true, members, invited: [] }));
    expect(asked).toHaveAccessibleDescription(BODY);
  });
});
