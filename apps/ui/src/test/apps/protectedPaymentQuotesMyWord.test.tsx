// covers: apps.pls-escrow-studio
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Someone whose name is the app's word for me ("You") is quoted in Protected Payment, as in the group's own lists: as
 * the recipient, among the recipients and mediators, on the mediator pill and in the invite notices. Offered plainly, "You" read as
 * paying or naming myself.
 */

await loadStudioLocale("en");

const ME = "me".padEnd(52, "y"), YOU = "you".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const plain = (el: Element) => (el.textContent ?? "").replace(/[⁦-⁩]/gu, "");
const texts = (testId: string) => screen.getAllByTestId(testId).map(plain);

describe("Protected Payment in a group with a member named You", () => {
  const group = groupView({ status: "active", epoch: 1, myKey: ME, members: [member({ key: ME, me: true }), member({ key: YOU, nick: "You" }), member({ key: BOB, nick: "Bob" })] });
  function render() {
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [], groups: [group] });
    return renderApp(<PlsEscrowStudio chat={{ linkId: `group:${group.id}`, contactName: group.name }} onClose={vi.fn()} />, { route: `/group/${group.id}` });
  }

  it("quotes them as the recipient and among the recipients, and keeps their initial", async () => {
    const { user } = render();
    expect(plain(screen.getByTestId("pls-protected-seller-name"))).toBe("“You”");
    expect(screen.getByTestId("pls-protected-party-other").querySelector("span[aria-hidden=true]")).toHaveTextContent(/^Y$/u);
    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    expect(texts("pls-protected-seller-option")).toEqual(["“You”", "Bob"]);
  });

  it("quotes them on the Auto arbitrator pill and among the mediators", async () => {
    const { user } = render();
    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    await user.click(screen.getAllByTestId("pls-protected-seller-option")[1]!);
    expect(plain(screen.getByTestId("pls-protected-seller-name"))).toBe("Bob");
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Auto arbitrator: “You”");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(texts("pls-protected-arb-option")).toContain("“You”");
  });
});

describe("Protected Payment from a 1:1 chat with a contact named You", () => {
  const contact = (id: string, label: string, fill: string) => ({ id, peerPubKeyZ32: fill.padEnd(52, "o"), label, profile: "paired-chat/1", dataLink: "open" }) as never;

  const group = groupView({
    status: "active",
    epoch: 1,
    myKey: ME,
    canSend: true,
    memberLinks: { "link-bob": BOB, "link-you": YOU },
    members: [member({ key: ME, me: true }), member({ key: YOU, nick: "You" }), member({ key: BOB, nick: "Bob" })],
  });
  function render(linkId: string, contactName: string) {
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [contact("link-you", "You", "y"), contact("link-bob", "Bob", "b")], groups: [group] });
    return renderApp(<PlsEscrowStudio chat={{ linkId, contactName }} onClose={vi.fn()} />, { route: `/chat/${linkId}` });
  }

  it("quotes the chat's contact as the recipient, and keeps their initial", () => {
    render("link-you", "You");
    expect(plain(screen.getByTestId("pls-protected-seller-name"))).toBe("“You”");
    expect(screen.getByTestId("pls-protected-party-other").querySelector("span[aria-hidden=true]")).toHaveTextContent(/^Y$/u);
  });

  it("quotes them as a mediator from another contact's chat, shared in a group", async () => {
    const { user } = render("link-bob", "Bob");
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Auto arbitrator: “You”");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(texts("pls-protected-arb-option")).toContain("“You”");
  });

  it("quotes them as a mediator from another contact's chat, with no group in common", async () => {
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [contact("link-you", "You", "y"), contact("link-bob", "Bob", "b")], groups: [] });
    const { user } = renderApp(<PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={vi.fn()} />, { route: "/chat/link-bob" });
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Invite mediator: “You”");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(texts("pls-protected-arb-option")).toContain("“You”");
  });

  it("quotes them among the recipients when opened outside a chat", async () => {
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [contact("link-you", "You", "y"), contact("link-bob", "Bob", "b")], groups: [] });
    const { user } = renderApp(<PlsEscrowStudio onClose={vi.fn()} />, { route: "/" });
    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    expect(texts("pls-protected-seller-option")).toEqual(["“You”", "Bob"]);
  });

  it("quotes them in the notice that waits for them to join the new group", async () => {
    fakeEngine.on("createGroup", async () => ({ groupId: "grp-new" }));
    fakeEngine.on("inviteToGroup", async () => undefined);
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [contact("link-you", "You", "y")], groups: [] });
    const { user } = renderApp(<PlsEscrowStudio chat={{ linkId: "link-you", contactName: "You" }} onClose={vi.fn()} />, { route: "/chat/link-you" });
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo files" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(plain(screen.getByTestId("pls-protected-waiting"))).toContain("goes to “You” as soon as"));
  });
});
