// covers: apps.pls-escrow-studio
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A group member whose nickname is the app's word for me ("You") is quoted in Protected Payment's seller and mediator
 * pickers, as in the group's own lists: offered plainly, "You" read as paying or naming myself.
 */

await loadStudioLocale("en");

const ME = "me".padEnd(52, "y"), YOU = "you".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = groupView({ status: "active", epoch: 1, myKey: ME, members: [member({ key: ME, me: true }), member({ key: YOU, nick: "You" }), member({ key: BOB, nick: "Bob" })] });

describe("Protected Payment in a group with a member named You", () => {
  function render() {
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links: [], groups: [group] });
    return renderApp(<PlsEscrowStudio chat={{ linkId: `group:${group.id}`, contactName: group.name }} onClose={vi.fn()} />, { route: `/group/${group.id}` });
  }
  const texts = (testId: string) => screen.getAllByTestId(testId).map(e => e.textContent);

  it("quotes them as the seller and among the sellers, and keeps their initial", async () => {
    const { user } = render();
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent(/^\u2068?“You”\u2069?$/u);
    expect(screen.getByTestId("pls-protected-party-other").querySelector("span[aria-hidden=true]")).toHaveTextContent(/^Y$/u);
    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    expect(texts("pls-protected-seller-option")).toEqual(["“You”", "Bob"]);
  });

  it("quotes them among the mediators", async () => {
    const { user } = render();
    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    await user.click(screen.getAllByTestId("pls-protected-seller-option")[1]);
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Bob");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(texts("pls-protected-arb-option")).toContain("“You”");
  });
});
