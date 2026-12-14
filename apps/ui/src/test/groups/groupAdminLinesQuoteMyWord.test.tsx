import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { LeaveGroupDialog } from "../../components/LeaveGroupDialog";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.remove-member, groups.admin-change, groups.hubs, groups.leave, groups.invite

/*
 * A member who calls themselves "You" (or Você, Tú…) is named in quotes in every line about them, as the typing line and
 * their messages do: the admin's Remove and Hand over admin, their questions, what the list says once they went through,
 * the hub choice and Leave's next admin read "Remove You?", "You is now the admin" and "You becomes the admin when you
 * leave", each a line about me.
 */

const ME = "me".padEnd(52, "y"), YOU = "you".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const roster = (nick: string) => [member({ key: ME, me: true, role: "admin" }), member({ key: YOU, nick }), member({ key: BOB, nick: "Bob", online: false })];

const LANGUAGES = [
  { language: "en", nick: "You", remove: "Remove “You”?", removed: "You removed ⁨“You”⁩", promote: "Make “You” the admin?", promoted: "⁨“You”⁩ is now the admin", next: "You are the admin: “You” becomes the admin when you leave." },
  { language: "pt", nick: "Você", remove: "Remover “Você”?", removed: "Você removeu ⁨“Você”⁩ do grupo", promote: "Tornar “Você” o admin?", promoted: "⁨“Você”⁩ agora administra o grupo", next: "Você é o admin: “Você” vira admin quando você sair." },
] as const;

describe.each(LANGUAGES)("in $language, a member named $nick", ({ language, nick, remove, removed, promote, promoted, next }) => {
  function open(extra: GroupMemberView[] = []) {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, members: [...roster(nick), ...extra] });
    fakeEngine.update({ groups: [group] });
    const rendered = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />, { language });
    const row = screen.getAllByTestId("group-member").find(r => r.dataset.key === YOU)!;
    return { ...rendered, row };
  }

  it("is quoted by Remove, its question and what the list says once they are out", async () => {
    const { user, engine, row } = open();
    engine.on("removeGroupMember", () => undefined);
    const button = within(row).getByTestId("group-remove-member");
    expect(button.getAttribute("aria-label")).toContain(`⁨“${nick}”⁩`);
    await user.click(button);
    expect(within(screen.getByTestId("group-remove-dialog")).getByRole("heading").textContent).toBe(remove);
    await user.click(screen.getByTestId("group-remove-confirm"));
    expect(await screen.findByText(removed)).toHaveAttribute("data-testid", "group-members-live");
  });

  it("is quoted by Hand over admin, its question and what the list says once it is done", async () => {
    const { user, engine, row } = open();
    engine.on("makeGroupAdmin", () => undefined);
    const button = within(row).getByTestId("group-make-admin");
    expect(button.getAttribute("aria-label")).toContain(`⁨“${nick}”⁩`);
    await user.click(button);
    expect(within(screen.getByTestId("group-make-admin-dialog")).getByRole("heading").textContent).toBe(promote);
    await user.click(screen.getByTestId("group-make-admin-confirm"));
    expect(await screen.findByText(promoted)).toHaveAttribute("data-testid", "group-members-live");
  });

  it("is quoted by their hub choice, past 16 members", () => {
    const many = Array.from({ length: 15 }, (_, i) => member({ key: `m${i}`.padEnd(52, "x"), nick: `Member ${i}` }));
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, hubs: { hub: false }, members: [...roster(nick), ...many] });
    fakeEngine.update({ groups: [group] });
    renderApp(<GroupMembersDialog group={group} onClose={() => {}} />, { language });
    const row = screen.getAllByTestId("group-member").find(r => r.dataset.key === YOU)!;
    expect(within(row).getByRole("combobox").getAttribute("aria-label")).toContain(`⁨“${nick}”⁩`);
  });

  it("is quoted as the next admin when I leave", () => {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, name: "Club", members: roster(nick) });
    renderApp(<LeaveGroupDialog group={group} onClose={() => {}} onConfirm={async () => {}} />, { language });
    expect(screen.getByTestId("group-leave-successor").textContent).toBe(next);
  });
});

/*
 * A contact whose chat is named "You" (or Você) is quoted the same way where the admin's list names them: the Invite
 * button a screen reader reads ("Invite You"), and handing the admin role over while my invitation to them is pending
 * ("Your invitation to You is withdrawn").
 */
const CONTACT_LINES = [
  { language: "en", contact: "You", withdrawn: "Your invitation to “You” is withdrawn. Bob can invite them again.", invite: "Invite \u2068“You”\u2069" },
  { language: "pt", contact: "Você", withdrawn: "Seu convite para “Você” é cancelado. Bob pode enviar um novo.", invite: "Convidar \u2068“Você”\u2069" },
] as const;

describe.each(CONTACT_LINES)("in $language, a contact named $contact", ({ language, contact, withdrawn, invite }) => {
  const contactLink = linkView({ id: "link-you", profile: "paired-chat/1", groups: true, label: contact });
  function open(invited: string[]) {
    const group = groupView({ status: "active", isAdmin: true, myKey: ME, members: [member({ key: ME, me: true, role: "admin" }), member({ key: BOB, nick: "Bob" })], invited });
    fakeEngine.update({ groups: [group], links: [contactLink] });
    return renderApp(<GroupMembersDialog group={group} onClose={() => {}} />, { language });
  }

  it("is quoted by their Invite's name", () => {
    open([]);
    const button = within(screen.getByTestId("group-invite-contact")).getByTestId("group-invite");
    expect(button).toHaveAccessibleName(invite);
  });

  it("is quoted where handing the admin role over withdraws my invitation to them", async () => {
    const { user } = open(["link-you"]);
    const row = screen.getAllByTestId("group-member").find(r => r.dataset.key === BOB)!;
    await user.click(within(row).getByTestId("group-make-admin"));
    const body = screen.getByTestId("group-make-admin-dialog").querySelector("p")!;
    expect(body).toHaveTextContent(withdrawn);
  });
});
