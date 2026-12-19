import { act, screen, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { REFUSAL_SHOWN_MS } from "../../components/ChatRow";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { markGroupRead } from "../../lib/groups";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.invite, groups.create

const member = (key: string): GroupMemberView => ({ key: key.padEnd(52, "y"), role: "member", me: false, online: true, missing: 0 });
const invitation = (patch: Partial<NonNullable<GroupView["invitation"]>> = {}) =>
  groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: "a".padEnd(52, "y"), members: 3, accepted: false, ...patch } });

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** The chat list with these groups in it, and where the router is. */
function sidebar(groups: GroupView[]) {
  fakeEngine.update({ groups });
  return renderApp(<UpdateProvider><Sidebar /><Routes><Route path="*" element={<Where />} /></Routes></UpdateProvider>);
}
const row = (id = "group-1") => screen.getAllByTestId("group-row").find(r => r.dataset.group === id)!;

describe("Sidebar: groups in the chat list", () => {
  it("shows an invitation with who sent it and how big the group is, to accept", async () => {
    const { user, engine } = sidebar([invitation()]);
    engine.on("acceptGroupInvitation", () => undefined);
    expect(row()).toHaveTextContent("Invited by \u2068Alice\u2069 · 3 members");
    await user.click(within(row()).getByTestId("group-accept"));
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    // Answering does not open the group.
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/$/);
  });

  it("Accept from the keyboard keeps the focus on the invitation's row once its buttons go", async () => {
    // It was left on the page's body: the next Tab started again from the top.
    const { user, engine } = sidebar([invitation(), { ...invitation(), id: "group-2" }]);
    engine.on("acceptGroupInvitation", ({ groupId }) => {
      fakeEngine.update({ groups: fakeEngine.state.groups.map(g => g.id === groupId ? { ...g, invitation: { ...g.invitation!, accepted: true } } : g) });
    });
    within(row()).getByTestId("group-accept").focus();
    await user.keyboard("{Enter}");
    expect(within(row()).queryByTestId("group-accept")).not.toBeInTheDocument();
    expect(within(row()).getByTestId("group-row-open")).toHaveFocus();
  });

  it("declines an invitation", async () => {
    const { user, engine } = sidebar([invitation({ contact: "", members: 1 })]);
    engine.on("declineGroupInvitation", () => undefined);
    expect(row()).toHaveTextContent("Invited by a contact · 1 member");
    await user.click(within(row()).getByTestId("group-decline"));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
  });

  // They were 24 px tall and 8 px apart on a phone's chat list, where a Decline that went says so to the inviter; with
  // `max-md:` alone they stayed so on a tablet or a phone on its side. `touch:` is `(width < 768px), (pointer: coarse)`.
  it("Accept, Decline, Try again and Delete on an invitation's row are a thumb's height on any touch screen", () => {
    sidebar([invitation(), { ...invitation({ accepted: true, viaLink: true, admin: "", stage: "knocked", unanswered: true }), id: "group-2" }, { ...invitation({ takenBack: true }), id: "group-3" }]);
    for (const [id, testId] of [["group-1", "group-accept"], ["group-1", "group-decline"], ["group-2", "group-link-retry"], ["group-3", "group-taken-back-delete"]]) {
      const button = within(row(id)).getByTestId(testId);
      expect(button).toHaveClass("touch:min-h-11", "touch:px-4");
      expect(button.className).not.toContain("max-md:");
      expect(button.parentElement).toHaveClass("touch:gap-3");
      expect(button.parentElement!.className).not.toContain("max-md:");
    }
  });

  it("keeps the invitation's buttons after an answer the engine refused", async () => {
    const { user, engine } = sidebar([invitation()]);
    engine.on("acceptGroupInvitation", () => { throw new Error("The admin is gone"); });
    await user.click(within(row()).getByTestId("group-accept"));
    expect(within(row()).getByTestId("group-accept")).toBeEnabled();
    expect(within(row()).getByTestId("group-answer-refused")).toHaveTextContent("That did not go through. Try again.");
  });

  it("says why Accept did nothing while the inviter's chat is not live yet, and forgets it after a while", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { user, engine } = sidebar([invitation(), { ...invitation({ contact: "" }), id: "group-2" }]);
      engine.on("acceptGroupInvitation", () => { throw new Error("The contact who invited you is not connected. Try again when they are."); });
      await user.click(within(row()).getByTestId("group-accept"));
      expect(within(row()).getByTestId("group-answer-refused")).toHaveTextContent("\u2068Alice\u2069 is not connected yet. Try again in a moment.");
      await user.click(within(row("group-2")).getByTestId("group-accept"));
      expect(within(row("group-2")).getByTestId("group-answer-refused")).toHaveTextContent("The contact who invited you is not connected yet. Try again in a moment.");
      act(() => { vi.advanceTimersByTime(REFUSAL_SHOWN_MS); });
      expect(within(row()).queryByTestId("group-answer-refused")).not.toBeInTheDocument();
      // Once the chat is live, Accept goes and nothing is said.
      engine.on("acceptGroupInvitation", () => undefined);
      await user.click(within(row()).getByTestId("group-accept"));
      expect(within(row()).queryByTestId("group-answer-refused")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["an accepted invitation", invitation({ accepted: true }), "Joining…"],
    ["a link waiting for the admin", invitation({ accepted: true, viaLink: true, admin: "" }), "Waiting for the admin's app…"],
    ["a link the admin answered", invitation({ accepted: true, viaLink: true }), "Joining…"],
    ["a community's link, knocked", { ...invitation({ accepted: true, viaLink: true, admin: "", stage: "knocked" }), profile: "community" as const }, "Waiting to be let in…"],
    ["a community's link a member answers", { ...invitation({ accepted: true, viaLink: true, admin: "", stage: "answered" }), profile: "community" as const }, "A member is letting you in…"],
    ["a full community", { ...invitation({ accepted: true, viaLink: true, admin: "", stage: "full", full: { n: 256, max: 256 } }), profile: "community" as const }, "This group is full"],
    ["a full private group", invitation({ accepted: true, viaLink: true, admin: "", stage: "full", full: { n: 32, max: 32 } }), "This group is full"],
    ["a private group waiting for its members' updates", invitation({ accepted: true, viaLink: true, admin: "", stage: "blocked", full: { n: 8, max: 32 } }), "This group is waiting for updates"],
    // As the page says it: nothing more is waited on, only the current link gets in.
    ["a community's link replaced while it was let in", { ...invitation({ accepted: true, viaLink: true, admin: "", stage: "replaced" }), profile: "community" as const }, "This link was replaced or turned off"],
  ])("says it is joining for %s, with nothing to answer", (_, group, status) => {
    sidebar([group]);
    expect(row()).toHaveTextContent(status);
    expect(within(row()).queryByTestId("group-accept")).not.toBeInTheDocument();
    expect(within(row()).queryByTestId("group-decline")).not.toBeInTheDocument();
  });

  it.each([["a private group", "mesh" as const], ["a community", "community" as const]])("a link nobody answered for an hour (%s) says so, with Try again and no Accept or Decline", async (_, profile) => {
    const { user, engine } = sidebar([{ ...invitation({ accepted: true, viaLink: true, admin: "", stage: "knocked", unanswered: true }), profile }]);
    engine.on("acceptGroupInvitation", () => undefined);
    expect(row()).toHaveTextContent("The link did not answer");
    expect(within(row()).queryByTestId("group-accept")).not.toBeInTheDocument();
    expect(within(row()).queryByTestId("group-decline")).not.toBeInTheDocument();
    await user.click(within(row()).getByTestId("group-link-retry"));
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/$/);
  });

  it("offers the answer again for an accept the inviter's app never answered", async () => {
    const { user, engine } = sidebar([invitation({ accepted: true, unanswered: true })]);
    expect(row()).toHaveTextContent("No answer from the inviter's app. Accept again, or decline.");
    expect(row()).not.toHaveTextContent("Joining…");
    engine.on("acceptGroupInvitation", () => undefined);
    engine.on("declineGroupInvitation", () => undefined);
    await user.click(within(row()).getByTestId("group-accept"));
    await user.click(within(row()).getByTestId("group-decline"));
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
  });

  it("says an invitation its inviter took back was taken back, with no answer to give, only Delete", async () => {
    const { user, engine } = sidebar([invitation({ takenBack: true })]);
    engine.on("declineGroupInvitation", () => undefined);
    expect(row()).toHaveTextContent("Invitation taken back");
    expect(within(row()).queryByTestId("group-accept")).not.toBeInTheDocument();
    expect(within(row()).queryByTestId("group-decline")).not.toBeInTheDocument();
    await user.click(within(row()).getByTestId("group-taken-back-delete"));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/$/);
  });

  it("Delete from the keyboard on a taken-back invitation's row hands the focus to the next row, or to New after the last", async () => {
    // It was left on the page's body: the next Tab started again from the top.
    const second = { ...invitation({ takenBack: true }), id: "group-2" };
    const { user, engine } = sidebar([invitation({ takenBack: true }), second]);
    engine.on("declineGroupInvitation", ({ groupId }) => {
      fakeEngine.update({ groups: fakeEngine.state.groups.filter(g => g.id !== groupId) });
    });
    within(row()).getByTestId("group-taken-back-delete").focus();
    await user.keyboard("{Enter}");
    expect(within(row("group-2")).getByTestId("group-row-open")).toHaveFocus();
    within(row("group-2")).getByTestId("group-taken-back-delete").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryAllByTestId("group-row")).toEqual([]);
    expect(screen.getByTestId("sidebar-new-chat")).toHaveFocus();
  });

  it("counts a group's members, and says why a group I am out of is over", () => {
    sidebar([
      groupView({ id: "g-active", name: "Climbing", status: "active", members: [member("a"), member("b")] }),
      groupView({ id: "g-removed", name: "Old", status: "removed", statusReason: "You were removed from this group" }),
      groupView({ id: "g-left", name: "", status: "left" }),
    ]);
    expect(row("g-active")).toHaveTextContent("Climbing2 members");
    expect(row("g-removed")).toHaveTextContent("You were removed from this group");
    expect(row("g-left")).toHaveTextContent("A groupleft");
  });

  it("gives a group's and a contact's name its own direction on the box that cuts it, so in Arabic a Latin name is cut at its end", () => {
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "seed-a", peerPubKeyB64: "a".repeat(52), encKeyB64: "enc", messages: [], createdAt: 1, nick: "Neighbour Ana" });
    sidebar([groupView({ id: "g-a", name: "Neighbourhood book club", status: "active" })]);
    const names = screen.getAllByTestId("chat-row-name");
    expect(names.map(name => [name.textContent, name.getAttribute("dir")]).sort()).toEqual([["Neighbour Ana", "auto"], ["Neighbourhood book club", "auto"]]);
    // A <bdi> inside it would leave nothing for `dir="auto"` to read the direction from (the page's would win).
    expect(names.flatMap(name => [...name.querySelectorAll("bdi")])).toEqual([]);
  });

  it("says why a group is over in the app's language", () => {
    fakeEngine.update({ groups: [groupView({ id: "g-removed", name: "Old", status: "removed", statusReason: "You were removed from this group" })] });
    renderApp(<UpdateProvider><Sidebar /><Routes><Route path="*" element={<Where />} /></Routes></UpdateProvider>, { language: "pt" });
    expect(row("g-removed")).toHaveTextContent("Removeram você deste grupo");
  });

  it("opens a group", async () => {
    const { user } = sidebar([groupView({ status: "active" })]);
    await user.click(row());
    expect(screen.getByTestId("where")).toHaveTextContent("/group/group-1");
  });

  it("marks a group with messages newer than when it was last read", () => {
    markGroupRead("g-read", 2_000);
    sidebar([
      groupView({ id: "g-new", status: "active", lastMessageAt: 1_000 }),
      groupView({ id: "g-read", status: "active", lastMessageAt: 1_000 }),
    ]);
    expect(within(row("g-new")).getByText("Friends")).toHaveClass("font-semibold");
    expect(within(row("g-read")).getByText("Friends")).not.toHaveClass("font-semibold");
  });

  it("finds groups by name", async () => {
    const { user } = sidebar([groupView({ id: "g-a", name: "Climbing", status: "active" }), groupView({ id: "g-b", name: "Chess", status: "active" })]);
    await user.type(screen.getByPlaceholderText("Search chats..."), "clim");
    expect(screen.getAllByTestId("group-row").map(r => r.dataset.group)).toEqual(["g-a"]);
  });

  it("finds a group without its accents, and says No results only when neither a group nor a chat matches", async () => {
    const chat = (id: string, nick: string): ChatSession =>
      ({ id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: id.repeat(52), encKeyB64: "enc", messages: [], createdAt: 1, nick });
    saveSession(chat("a", "José"));
    saveSession(chat("b", "Ana"));
    const { user } = sidebar([groupView({ id: "g-a", name: "Café da manhã", status: "active" }), groupView({ id: "g-b", name: "Chess", status: "active" })]);
    const search = screen.getByPlaceholderText("Search chats...");
    // A group matches, no chat does: the group, and no "No results" under it.
    await user.type(search, "ches");
    expect(screen.getAllByTestId("group-row").map(r => r.dataset.group)).toEqual(["g-b"]);
    expect(screen.queryByText("No results found")).not.toBeInTheDocument();
    // A group's name without its accents.
    await user.clear(search);
    await user.type(search, "cafe");
    expect(screen.getAllByTestId("group-row").map(r => r.dataset.group)).toEqual(["g-a"]);
    expect(screen.queryByText("No results found")).not.toBeInTheDocument();
    // A contact's name without its accent.
    await user.clear(search);
    await user.type(search, "jose");
    expect(screen.getByText("José")).toBeInTheDocument();
    expect(screen.queryByText("Ana")).not.toBeInTheDocument();
    expect(screen.queryByText("No results found")).not.toBeInTheDocument();
    // Nothing matches.
    await user.clear(search);
    await user.type(search, "zzz");
    expect(screen.queryAllByTestId("group-row")).toEqual([]);
    expect(screen.getByText("No results found")).toBeInTheDocument();
  });

  it("says No results when no group matches and there are no chats", async () => {
    const { user } = sidebar([groupView({ id: "g-a", name: "Climbing", status: "active" })]);
    await user.type(screen.getByPlaceholderText("Search chats..."), "zzz");
    expect(screen.queryAllByTestId("group-row")).toEqual([]);
    expect(screen.getByText("No results found")).toBeInTheDocument();
  });

  it("creates a group from New, and opens it", async () => {
    const { user, engine } = sidebar([]);
    engine.on("createGroup", () => ({ groupId: "fresh" }));
    await user.click(screen.getByTestId("sidebar-new-more"));
    await user.click(screen.getByTestId("new-group"));
    await user.type(screen.getByTestId("new-group-name"), "Book club{Enter}");
    expect(engine.callsTo("createGroup")).toEqual([{ name: "Book club", profile: "community" }]);
    expect(await screen.findByText("/group/fresh")).toBeInTheDocument();
    expect(screen.queryByTestId("new-group-dialog")).not.toBeInTheDocument();
  });

  it("gives the focus back to New ▾ when New group closes without a group, by Cancel or by Escape", async () => {
    const { user } = sidebar([]);
    const more = screen.getByTestId("sidebar-new-more");
    for (const close of ["cancel", "escape"] as const) {
      await user.click(more);
      await user.click(screen.getByTestId("new-group"));
      const dialog = screen.getByTestId("new-group-dialog");
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      if (close === "cancel") await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      else act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
      expect(screen.queryByTestId("new-group-dialog")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(more);
    }
  });

  // On a phone, and at 200 % zoom, the menu is a sheet over the page, hung at the body's end: opened from the keys, the
  // focus stayed on New ▾ behind its backdrop, the arrow keys did nothing and Tab went on to Join behind it.
  it("New ▾ opened from the keys puts the focus on its first row, wide and on a phone, and the arrows go down to Group", async () => {
    const viewport = (width: number) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 640 });
    try {
      for (const width of [1024, 375]) {
        viewport(width);
        const { user, unmount } = sidebar([]);
        const more = screen.getByTestId("sidebar-new-more");
        more.focus();
        await user.keyboard("{Enter}");
        const menu = screen.getByTestId("sidebar-new-menu");
        expect(menu.dataset.menu).toBe(width < 768 ? "sheet" : "popover");
        expect(menu).toContainElement(document.activeElement as HTMLElement);
        await user.keyboard("{ArrowDown}");
        expect(document.activeElement).toBe(screen.getByTestId("new-group"));
        await user.keyboard("{Escape}");
        expect(screen.queryByTestId("sidebar-new-menu")).not.toBeInTheDocument();
        expect(document.activeElement).toBe(more);
        unmount();
      }
    } finally {
      viewport(1024);
    }
  });
});
