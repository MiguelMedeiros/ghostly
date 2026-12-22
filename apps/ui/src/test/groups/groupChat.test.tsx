import { act, screen, within } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readStatusCard } from "@ghostly/core";
import type { GroupJoinStage, GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { NotSent } from "@ghostly/browser/engine/notSent";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";
import { groupChat, mutedUntil, setChatMute } from "../../lib/chatMute";
import { groupReadAt, markGroupRead } from "../../lib/groups";
import { getSessionDraft } from "../../lib/storage";

// covers: groups.send, groups.leave, groups.forget, groups.rotate, groups.link.join

const ALICE = "alice".padEnd(52, "y"), BOB = "bob".padEnd(52, "y"), ME = "me".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: false, missing: 0, ...patch });
const members = [member({ key: ME, me: true, online: true }), member({ key: ALICE, nick: "Alice", role: "admin", online: true }), member({ key: BOB, nick: "Bob" })];
const active = (patch: Partial<GroupView> = {}) => groupView({ status: "active", epoch: 1, members, ...patch });
const stored = (patch: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:group-1", id: "g1", text: "", sender: "peer", timestamp: 1_700_000_000_000, via: "datalink", ...patch });

/** Opens /group/group-1 as the app routes it, with the group in the engine's state and its history. */
function openGroup(group: GroupView | null, history: StoredMessage[] = []) {
  fakeEngine.on("groupMessages", () => history).on("updateSettings", () => undefined);
  if (group) fakeEngine.update({ groups: [group] });
  return renderApp(<Routes>
    <Route path="/" element={<p>Chat list</p>} />
    <Route path="/group/:groupId" element={<GroupChat />} />
  </Routes>, { route: "/group/group-1" });
}

const composer = () => screen.getByRole("textbox");

describe("GroupChat: what the header says", () => {
  it("counts the members and who of the others can be reached", () => {
    openGroup(active());
    expect(screen.getByTestId("group-name")).toHaveTextContent("Friends");
    expect(screen.getByTestId("group-members")).toHaveTextContent("3 members · 1 of 2 reachable");
    expect(screen.getByTestId("group-chat")).toHaveAttribute("data-status", "active");
    expect(screen.queryByTestId("group-notice")).not.toBeInTheDocument();
    expect(composer()).toBeEnabled();
  });

  it("gives the group's name its own direction, so in Arabic a Latin name is cut at its end, not its start", () => {
    openGroup(active({ name: "Neighbourhood book club" }));
    expect(screen.getByTestId("group-name")).toHaveAttribute("dir", "auto");
  });

  it("makes the members line under the name a 24 px tap target on a phone", () => {
    openGroup(active());
    expect(screen.getByTestId("group-members").className.split(/\s+/)).toContain("touch:min-h-[24px]");
  });

  it("makes ⋮ and the connection button 44 px on a phone, as the chat header's and the group's own Back", () => {
    // They were 38 px (`max-md:p-2.5` around an 18 px icon) beside the 44 px Back.
    openGroup(active());
    for (const id of ["group-options", "group-connection-options"]) expect(screen.getByTestId(id)).toHaveClass("touch:h-[44px]", "touch:w-[44px]", "touch:p-0");
  });

  it("makes the Tasks button 44 px on a touch screen too, as ⋮ and the connection button beside it", async () => {
    // It grew only below 768 px (`max-md:`): on a phone on its side or a tablet it stayed 34 px between two 44 px ones.
    const card = readStatusCard({ kind: "task", id: "relay", title: "Fix relay rotation", status: "running" })!;
    openGroup(active(), [stored({ text: "Working on it", member: ALICE, card })]);
    expect(await screen.findByTestId("chat-tasks")).toHaveClass("touch:h-[44px]", "touch:w-[44px]", "touch:p-0");
  });

  it("names a group that has no name", () => {
    openGroup(active({ name: "", members: [members[0]] }));
    expect(screen.getByTestId("group-name")).toHaveTextContent("A group");
    expect(screen.getByTestId("group-members").textContent).toBe("1 member");
  });

  it("with nobody else in it (just created, or everyone left), counts the members and no reachability", () => {
    openGroup(active({ members: [members[0]] }));
    expect(screen.getByTestId("group-members").textContent).toBe("1 member");
  });

  it("a community with nobody else in it says neither connecting nor relaying, as its connection icon says only you", () => {
    // Its app is not a hub yet (its first beacon read, or the relays down): it said "connecting…" for as long as that lasted.
    openGroup(active({ profile: "community", members: [members[0]], community: { hub: false, hubs: 0, connected: 0 } }));
    expect(screen.getByTestId("group-members").textContent).toBe("1 member");
    // A hub, alone: it relays for nobody.
    act(() => fakeEngine.update({ groups: [active({ profile: "community", members: [members[0]], community: { hub: true, hubs: 1, connected: 0 } })] }));
    expect(screen.getByTestId("group-members").textContent).toBe("1 member");
  });

  it("says who invited me while it is an invitation, with Accept and Decline and nothing a member has", async () => {
    // On a phone the page is the only way in from the row: it was an empty chat with a field that took nothing.
    const { user, engine } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } }));
    engine.on("acceptGroupInvitation", () => { throw new Error("The contact who invited you is not connected. Try again when they are."); }).on("declineGroupInvitation", () => undefined);
    expect(screen.getByTestId("group-chat")).toHaveAttribute("data-status", "invitation");
    expect(screen.getByTestId("group-members")).toHaveTextContent("Invitation from \u2068Alice\u2069");
    const card = screen.getByTestId("group-invitation");
    expect(card).toHaveTextContent("Friends");
    expect(card).toHaveTextContent("Invited by \u2068Alice\u2069 · 3 members");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("group-options"));
    expect(screen.queryByTestId("chat-search-open")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-options-menu")).not.toHaveTextContent("Move to folder");
    await user.keyboard("{Escape}");
    await user.click(within(card).getByTestId("group-accept"));
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(await within(card).findByTestId("group-answer-refused")).toHaveTextContent("\u2068Alice\u2069 is not connected yet. Try again in a moment.");
    await user.click(within(card).getByTestId("group-decline"));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
  });

  it("opens no member list on an invitation: the engine knows no member yet, only the count the card says", async () => {
    // It opened "0 members" (with the read rules) under a card that says 3 members.
    const { user } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Ana", admin: ALICE, members: 3, accepted: false } }));
    await user.click(screen.getByTestId("group-members"));
    await user.click(screen.getByTestId("group-avatar"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("group-avatar-open")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-members").tagName).not.toBe("BUTTON");
    await user.click(screen.getByTestId("group-options"));
    const menu = screen.getByTestId("group-options-menu");
    expect(menu).not.toHaveTextContent("Members");
    expect(screen.queryByTestId("chat-mute-open")).not.toBeInTheDocument();
    expect(within(menu).getByTestId("group-forget")).toBeInTheDocument();
  });

  it.each([["a mouse", false], ["a touch screen", true]] as const)("Accept from the keyboard hands the focus to the group's ⋮ while it joins, not the page (%s)", async (_, touch) => {
    // With a mouse the message field takes it once it is there; on a touch screen it waits for a tap (touchOnly.ts).
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === "(any-pointer: coarse)" || query === "(any-pointer: fine)"
      ? ({ ...matchMedia(query), matches: query === "(any-pointer: coarse)" ? touch : !touch } as MediaQueryList) : matchMedia(query));
    const invitation = { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false };
    const { user, engine } = openGroup(groupView({ canSend: false, invitation }));
    engine.on("acceptGroupInvitation", () => { fakeEngine.update({ groups: [groupView({ canSend: false, invitation: { ...invitation, accepted: true } })] }); });
    screen.getByTestId("group-accept").focus();
    await user.keyboard("{Enter}");
    expect(await within(screen.getByTestId("group-invitation")).findByText("Joining…")).toBeInTheDocument();
    expect(screen.queryByTestId("group-accept")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-options")).toHaveFocus();
    act(() => engine.update({ groups: [active()] }));
    expect(touch ? screen.getByTestId("group-options") : composer()).toHaveFocus();
  });

  it.each([["removed", "removed"], ["no status", undefined]] as const)("asks a member invited back over the history kept from before (%s)", async (_, status) => {
    openGroup(groupView({ status, canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } }),
      [stored({ id: "old", text: "from before", member: ALICE })]);
    expect(screen.getByTestId("group-invitation")).toHaveTextContent("Invited by \u2068Alice\u2069 · 3 members");
    expect(screen.getByTestId("group-accept")).toBeInTheDocument();
    expect(await screen.findByText("from before")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps the band over a member invited back while the history kept from before is still being read", async () => {
    // After a reload its rows came a moment after the page: until then it was the whole-page card of a fresh invitation,
    // whose Decline goes to the chat list, and then turned into the band over the history.
    let rows!: (list: StoredMessage[]) => void;
    const later = new Promise<StoredMessage[]>(resolve => { rows = resolve; });
    fakeEngine.on("groupMessages", () => later).on("messagePage", () => later.then(messages => ({ messages })) as never).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ lastMessageAt: 1_700_000_000_000, canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } })] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(screen.getByTestId("group-invitation")).toHaveClass("border-b");
    expect(screen.getByTestId("group-reading")).toBeInTheDocument();
    rows([stored({ id: "old", text: "from before", member: ALICE })]);
    expect(await screen.findByText("from before")).toBeInTheDocument();
    expect(screen.getByTestId("group-invitation")).toHaveClass("border-b");
  });

  /** Every look the invitation takes while the page is up, in order: "card" (the whole page) or "band" (over the history). */
  function invitationLooks(): string[] {
    const looks: string[] = [];
    const look = () => {
      const el = document.querySelector("[data-testid=group-invitation]");
      const now = !el ? undefined : el.classList.contains("border-b") ? "band" : "card";
      if (now && looks[looks.length - 1] !== now) looks.push(now);
    };
    const watcher = new MutationObserver(look);
    watcher.observe(document.body, { childList: true, subtree: true, attributes: true });
    onTestFinished(() => watcher.disconnect());
    return looks;
  }

  it("keeps the band over a member invited back whose kept history is only membership lines, from the first render", async () => {
    // Membership lines leave lastMessageAt at 0 (only messages count), so after a reload it opened as the whole-page card
    // of a fresh invitation, whose Decline goes to the chat list, until the line came and it turned into the band.
    let rows!: (list: StoredMessage[]) => void;
    const later = new Promise<StoredMessage[]>(resolve => { rows = resolve; });
    fakeEngine.on("groupMessages", () => later).on("messagePage", () => later.then(messages => ({ messages })) as never).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ lastMessageAt: 0, canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false, kept: true } })] });
    const looks = invitationLooks();
    renderApp(<Routes><Route path="/" element={<p>Chat list</p>} /><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(screen.getByTestId("group-invitation")).toHaveClass("border-b");
    await act(async () => { rows([stored({ id: "event:2:removed:1", event: "removed", text: "You were removed" })]); await later; });
    expect(await screen.findByTestId("group-event")).toBeInTheDocument();
    expect(screen.getByTestId("group-invitation")).toHaveClass("border-b");
    expect(looks).toEqual(["band"]);
  });

  it("opens a fresh invitation (nothing kept from before) as the whole-page card at once, while its history is read", async () => {
    fakeEngine.on("groupMessages", () => new Promise(() => {})).on("messagePage", () => new Promise(() => {}) as never).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ lastMessageAt: 0, canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false, kept: false } })] });
    const looks = invitationLooks();
    renderApp(<Routes><Route path="/" element={<p>Chat list</p>} /><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(screen.getByTestId("group-invitation")).not.toHaveClass("border-b");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(looks).toEqual(["card"]);
  });

  const takenBack = groupView({ name: "Book club", canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false, takenBack: true } });
  it("says who took an invitation back, and what to do", () => {
    openGroup(takenBack);
    expect(screen.getByTestId("group-members")).toHaveTextContent("Invitation taken back");
    expect(screen.getByTestId("group-taken-back")).toHaveTextContent("\u2068Alice\u2069 took back the invitation to \u2068Book club\u2069" + "Ask \u2068Alice\u2069 for a new invitation or the group's link.");
    expect(screen.queryByText("This group is gone from this device.")).not.toBeInTheDocument();
  });

  it("says an invitation was taken back in the app's language", () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [takenBack] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    expect(screen.getByTestId("group-taken-back")).toHaveTextContent("\u2068Alice\u2069 retirou o convite para \u2068Book club\u2069" + "Peça a \u2068Alice\u2069 um novo convite ou o link do grupo.");
  });

  it("says an invitation to a group with no name was taken back in a sentence of its own, not with \"A group\" mid-sentence", () => {
    const noName = (contact: string) => groupView({ name: "", canSend: false, invitation: { linkId: "link-1", contact, admin: ALICE, members: 3, accepted: false, takenBack: true } });
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    for (const [contact, language, words] of [
      ["Ana", "en", "\u2068Ana\u2069 took back the invitation to the group"], ["Ana", "pt", "\u2068Ana\u2069 retirou o convite para o grupo"],
      ["", "en", "The invitation to the group was taken back"], ["", "pt", "O convite para o grupo foi retirado"],
    ] as const) {
      fakeEngine.update({ groups: [noName(contact)] });
      const { unmount } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language });
      const card = screen.getByTestId("group-taken-back");
      expect(card).toHaveTextContent(words);
      expect(card).not.toHaveTextContent(/A group|Um grupo/);
      unmount();
    }
  });

  it("says an invitation came from a contact when it does not know their name", () => {
    openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "", admin: ALICE, members: 3, accepted: true } }));
    expect(screen.getByTestId("group-members")).toHaveTextContent("Invitation from a contact");
  });

  it("Decline on the invitation's own page goes back to the chat list: the group is gone from here", async () => {
    const { user, engine } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } }));
    // The engine deletes a declined invitation with nothing kept: the page would be left saying the group is gone.
    engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: [] }); });
    within(screen.getByTestId("group-invitation")).getByTestId("group-decline").focus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it("Delete from the keyboard on a taken-back invitation's page hands the focus to the next row of the list, or to New", async () => {
    // It was left on the page's body once home: the next Tab started again from the top.
    const other = { ...takenBack, id: "group-2" };
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    for (const [groups, next] of [[[takenBack, other], "group-2"], [[takenBack], undefined]] as const) {
      fakeEngine.update({ groups: [...groups] });
      const { user, engine, unmount } = renderApp(<UpdateProvider><Sidebar /><Routes>
        <Route path="/" element={<p>Chat list</p>} />
        <Route path="/group/:groupId" element={<GroupChat />} />
      </Routes></UpdateProvider>, { route: "/group/group-1" });
      engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: groups.slice(1) }); });
      within(screen.getByTestId("group-invitation")).getByTestId("group-taken-back-delete").focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByText("Chat list")).toBeInTheDocument();
      const row = next && screen.getAllByTestId("group-row").find(r => r.dataset.group === next)!;
      expect(row ? within(row).getByTestId("group-row-open") : screen.getByTestId("sidebar-new-chat")).toHaveFocus();
      unmount();
    }
  });

  it("a Decline the engine refuses keeps the invitation's page, and says why", async () => {
    const { user, engine } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } }));
    engine.on("declineGroupInvitation", () => { throw new Error("No invitation to decline"); });
    await user.click(within(screen.getByTestId("group-invitation")).getByTestId("group-decline"));
    expect(await screen.findByTestId("group-answer-refused")).toBeInTheDocument();
    expect(screen.queryByText("Chat list")).not.toBeInTheDocument();
  });

  it("Decline on the band over a member's kept history stays on the group", async () => {
    const { user, engine } = openGroup(groupView({ status: "removed", canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false } }),
      [stored({ id: "old", text: "from before", member: ALICE })]);
    engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: [groupView({ status: "removed", canSend: false })] }); });
    await screen.findByText("from before");
    await user.click(within(screen.getByTestId("group-invitation")).getByTestId("group-decline"));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    await screen.findByText("from before");
    expect(screen.queryByText("Chat list")).not.toBeInTheDocument();
  });

  // The band goes with the button: Accept there hands the focus to the ⋮, a Decline left it on the page's body.
  it.each([["Decline", "group-decline", false], ["Delete of a taken-back invitation", "group-taken-back-delete", true]] as const)(
    "%s by keyboard on the band over a member's kept history gives the focus to the group's ⋮", async (_, button, takenBack) => {
      const { user, engine } = openGroup(groupView({ status: "removed", canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false, takenBack } }),
        [stored({ id: "old", text: "from before", member: ALICE })]);
      engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: [groupView({ status: "removed", canSend: false })] }); });
      await screen.findByText("from before");
      act(() => within(screen.getByTestId("group-invitation")).getByTestId(button).focus());
      await user.keyboard("{Enter}");
      await vi.waitFor(() => expect(screen.queryByTestId("group-invitation")).not.toBeInTheDocument());
      expect(screen.getByTestId("group-options")).toHaveFocus();
    });

  it("says the group is gone when this device does not have it, with a way back to the chat list", async () => {
    // Deleted on another device, say: the group page has no tabs, and an installed iPhone web app no system back.
    const { user } = openGroup(null);
    expect(screen.getByText("This group is gone from this device.")).toBeInTheDocument();
    await user.click(within(screen.getByTestId("group-gone")).getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it("says nothing is gone while the app is still loading its groups, and opens the group once they are in", () => {
    // The app opened again on a group's page (a reload, Desktop started again): the engine's first state has no groups yet.
    fakeEngine.update({ groups: [], groupsLoaded: undefined });
    openGroup(null);
    expect(screen.queryByTestId("group-gone")).not.toBeInTheDocument();
    expect(screen.queryByText("This group is gone from this device.")).not.toBeInTheDocument();
    act(() => fakeEngine.update({ groups: [active()], groupsLoaded: true }));
    expect(screen.getByTestId("group-name")).toHaveTextContent("Friends");
    expect(screen.queryByTestId("group-gone")).not.toBeInTheDocument();
  });
});

describe("GroupChat: joining through a link", () => {
  const viaLink = (admin: string) => groupView({ canSend: false, invitation: { linkId: "", contact: "", admin, members: 0, accepted: true, viaLink: true } });

  it("opens no member list while knocking: the engine knows no member until the group lets me in", async () => {
    // The line under the name and the avatar were buttons: they opened "0 members" under "Waiting to be let in".
    const { user } = openGroup(viaLink(""));
    await user.click(screen.getByTestId("group-members"));
    await user.click(screen.getByTestId("group-avatar"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("group-avatar-open")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-members").tagName).not.toBe("BUTTON");
    await user.click(screen.getByTestId("group-options"));
    expect(screen.getByTestId("group-options-menu")).not.toHaveTextContent("Members");
  });

  it("closes a members panel left open when the page turns into one with no member list: invited back, a link's knock", async () => {
    // Removed while looking at it, then invited back: it stayed, saying "0 members" over the invitation.
    const { user } = openGroup(groupView({ status: "removed", canSend: false, epoch: 2, members }));
    await user.click(screen.getByTestId("group-members"));
    expect(screen.getByTestId("group-members-dialog")).toBeInTheDocument();
    act(() => fakeEngine.update({ groups: [groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Alice", admin: ALICE, members: 3, accepted: false, kept: true } })] }));
    expect(screen.queryByTestId("group-members-dialog")).not.toBeInTheDocument();
    // Back in, it does not open again by itself.
    act(() => fakeEngine.update({ groups: [active()] }));
    expect(screen.queryByTestId("group-members-dialog")).not.toBeInTheDocument();
    // Another group's knock through its link opened over it (a link from outside the app) does not show it either.
    await user.click(screen.getByTestId("group-members"));
    act(() => fakeEngine.update({ groups: [viaLink("")] }));
    expect(screen.queryByTestId("group-members-dialog")).not.toBeInTheDocument();
  });

  it("waits for the admin's app, and says it can be left alone", () => {
    openGroup(viaLink(""));
    expect(screen.getByTestId("group-members")).toHaveTextContent("Joining through a link");
    expect(screen.getByTestId("group-joining")).toHaveTextContent("Waiting to be let in");
    expect(screen.getByTestId("group-joining")).toHaveTextContent("It happens once the admin's app is open. You can leave this page.");
    // Nothing to write until the group lets you in: no composer at all.
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("still knocking after two minutes: says the link may have been replaced, and not before", async () => {
    openGroup(groupView({ profile: "community", createdAt: Date.now() - 2 * 60_000 + 400, canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked" } }));
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
    expect(await screen.findByTestId("group-joining-stale", {}, { timeout: 3_000 })).toHaveTextContent("Still no answer. If the link was replaced, ask for the new one.");
  });

  it("others knocking too: says how many wait, and after two minutes that the group is busy, not that the link may be dead", async () => {
    const knocking = (waiting: number | undefined, age = 0) => groupView({ profile: "community", createdAt: Date.now() - age, canSend: false,
      invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked", ...(waiting && { waiting }) } });
    const view = openGroup(knocking(3));
    expect(screen.getByTestId("group-joining-queue")).toHaveTextContent("3 more people are waiting to be let in.");
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
    act(() => view.engine.update({ groups: [knocking(1)] }));
    expect(screen.getByTestId("group-joining-queue")).toHaveTextContent("1 more person is waiting to be let in.");
    // Alone at the door: nothing about a queue.
    act(() => view.engine.update({ groups: [knocking(undefined)] }));
    expect(screen.queryByTestId("group-joining-queue")).not.toBeInTheDocument();
    // Two minutes on, still behind others: a wait, in words that do not send the person to ask for another link.
    act(() => view.engine.update({ groups: [knocking(2, 2 * 60_000 - 400)] }));
    const hint = await screen.findByTestId("group-joining-stale", {}, { timeout: 3_000 });
    expect(hint).toHaveTextContent("Still waiting: the group lets people in a few at a time.");
    expect(hint).not.toHaveTextContent("link was replaced");
  });

  it("a link nobody answered for an hour: says so, no longer spins, and Try again knocks again", async () => {
    const { user, engine } = openGroup(groupView({ createdAt: Date.now() - 2 * 60 * 60_000, canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked", unanswered: true } }));
    engine.on("acceptGroupInvitation", () => undefined);
    const card = screen.getByTestId("group-joining");
    expect(card).toHaveTextContent("This link did not answer");
    expect(card).toHaveTextContent("Nobody let you in for an hour, so this app stopped knocking.");
    expect(card.querySelector(".animate-spin")).toBeNull();
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
    await user.click(within(card).getByTestId("group-link-retry"));
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
  });

  it("Try again on a link nobody answered keeps the focus on the card, on its Cancel joining", async () => {
    // Try again goes once the knock starts again: the focus went with it, to the page.
    const joining = (unanswered: boolean) => groupView({ createdAt: Date.now() - 2 * 60 * 60_000, canSend: false,
      invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocking", ...(unanswered && { unanswered }) } });
    const { user, engine } = openGroup(joining(true));
    engine.on("acceptGroupInvitation", () => { fakeEngine.update({ groups: [joining(false)] }); });
    within(screen.getByTestId("group-joining")).getByTestId("group-link-retry").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("group-link-retry")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-joining-cancel")).toHaveFocus();
  });

  it("a full community: says it is full (n of max), with the knock left, and never that the link may be old", async () => {
    openGroup(groupView({ profile: "community", createdAt: Date.now() - 2 * 60_000 + 400, canSend: false,
      invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "full", full: { n: 256, max: 256 } } }));
    const card = screen.getByTestId("group-joining");
    expect(card).toHaveTextContent("This group is full");
    expect(card).toHaveTextContent("It has 256 of 256 members. You get in once someone leaves: keep the app open.");
    expect(screen.getByTestId("group-joining-live")).toHaveTextContent("This group is full");
    expect(within(card).getByTestId("group-joining-steps").querySelector("li")).toHaveAttribute("data-state", "done");
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
  });

  it("a private group waiting for its members' updates: says so, with the knock left, and never that the link may be old", async () => {
    openGroup(groupView({ createdAt: Date.now() - 2 * 60_000 + 400, canSend: false,
      invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "blocked", full: { n: 8, max: 32 } } }));
    const card = screen.getByTestId("group-joining");
    expect(card).toHaveTextContent("This group is waiting for updates");
    expect(card).toHaveTextContent("It takes new members again once everyone in it has an updated Ghostly.");
    expect(screen.getByTestId("group-joining-live")).toHaveTextContent("This group is waiting for updates");
    expect(within(card).getByTestId("group-joining-steps").querySelector("li")).toHaveAttribute("data-state", "done");
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
  });

  it("a knock someone answered is not told the link may be old", () => {
    openGroup(groupView({ createdAt: Date.now() - 10 * 60_000, canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "answered" } }));
    expect(screen.getByTestId("group-joining")).toHaveTextContent("The admin's app saw you knock");
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
  });

  it("an app with no WebRTC but native transports is told it is in in a moment, as any", () => {
    // Ghostly Desktop on Linux: Iroh or HyperDHT carry the entry session (WISP 902 § Transports).
    fakeEngine.update({ transport: { protocol: "webrtc/1", relays: [], webrtc: false } });
    openGroup({ ...groupView({ canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "answered" } }), profile: "community" });
    expect(screen.getByTestId("group-joining")).not.toHaveTextContent("Groups can't connect from this app yet");
  });

  it("an app with no transport for group links says it cannot get in from here, not that it is in in a moment", () => {
    fakeEngine.update({ transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false } });
    openGroup({ ...groupView({ canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "answered" } }), profile: "community" });
    const card = screen.getByTestId("group-joining");
    expect(card).toHaveTextContent("Groups can't connect from this app yet");
    expect(card).toHaveTextContent("Open the group in the web app or on another device.");
    expect(card).not.toHaveTextContent("You are in in a moment");
    expect(card.querySelector(".animate-spin")).toBeNull();
    expect(screen.getByTestId("group-joining-cancel")).toBeInTheDocument();
  });

  it("with Hide my IP on and no transport for group links, the joining card says Hide my IP is why", () => {
    fakeEngine.update({ transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false }, settings: { ...fakeEngine.state.settings, relayOnly: true } });
    openGroup({ ...groupView({ canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "answered" } }), profile: "community" });
    const card = screen.getByTestId("group-joining");
    expect(card).toHaveTextContent("With Hide my IP on, HyperDHT needs a HyperDHT relay · Settings, Network");
    expect(card).not.toHaveTextContent("web app");
  });

  it("Cancel joining is a thumb's height on a phone (including >= 768 px phones on their side)", () => {
    // It was 24 px tall, the only way off the joining card.
    openGroup({ ...groupView({ canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked" } }), profile: "community" });
    expect(screen.getByTestId("group-joining-cancel")).toHaveClass("touch:min-h-11", "touch:px-3");
  });

  it("says when the admin's app answered", () => {
    openGroup(viaLink(ALICE));
    expect(screen.getByTestId("group-members")).toHaveTextContent("Joining…");
    expect(screen.getByTestId("group-joining")).toHaveTextContent("Joining ⁨Friends⁩…");
    expect(screen.getByTestId("group-joining")).toHaveTextContent("The admin's app answered: getting the group's keys.");
  });

  it("the joining card's title keeps the group's name in its own direction", () => {
    // It was put in as it is: in Arabic, "Book club!" read "!Book club" (the "!" taken by the line's direction).
    openGroup({ ...viaLink(ALICE), name: "Book club!" });
    expect(screen.getByRole("heading", { name: "Joining ⁨Book club!⁩…" })).toBeInTheDocument();
  });

  it("let into a community five minutes ago and still no keys: says no member could finish, and to ask for the current link", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The welcome was lost and the link replaced since: nobody answers the old link's knocks any more.
      const admitted = (admittedAt: number) => groupView({ profile: "community", canSend: false,
        invitation: { linkId: "", contact: "", admin: ALICE, members: 0, accepted: true, viaLink: true, stage: "admitted", admittedAt } });
      const stuck = "No member could finish letting you in. Ask someone in the group for the current link.";
      const view = openGroup(admitted(Date.now()));
      const card = screen.getByTestId("group-joining");
      expect(card).toHaveTextContent("A member's app answered: getting the group's keys. You are in in a moment.");
      act(() => { vi.advanceTimersByTime(5 * 60_000 - 1_000); });
      expect(card).not.toHaveTextContent(stuck);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(card).toHaveTextContent(stuck);
      expect(card).not.toHaveTextContent("You are in in a moment");
      expect(spoken()).toEqual([stuck]);
      // It keeps knocking: the steps and Cancel joining stay.
      expect(screen.getByTestId("group-joining-steps")).toHaveAttribute("data-stage", "admitted");
      expect(screen.getByTestId("group-joining-cancel")).toBeInTheDocument();
      // Let in again since (a member answered a later knock): the moment starts over.
      act(() => view.engine.update({ groups: [admitted(Date.now())] }));
      expect(card).toHaveTextContent("You are in in a moment");
    } finally { vi.useRealTimers(); }
  });

  it("welcomed within five minutes: never told no member could finish", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = openGroup(groupView({ profile: "community", canSend: false,
        invitation: { linkId: "", contact: "", admin: ALICE, members: 0, accepted: true, viaLink: true, stage: "admitted", admittedAt: Date.now() } }));
      act(() => { vi.advanceTimersByTime(4 * 60_000); });
      act(() => view.engine.update({ groups: [active()] }));
      act(() => { vi.advanceTimersByTime(2 * 60_000); });
      expect(document.body).not.toHaveTextContent("No member could finish letting you in");
    } finally { vi.useRealTimers(); }
  });

  const staged = (stage: GroupJoinStage, admin = "") => groupView({ canSend: false, invitation: { linkId: "", contact: "", admin, members: 0, accepted: true, viaLink: true, stage } });
  const steps = () => within(screen.getByTestId("group-joining-steps")).getAllByRole("listitem").map(li => li.getAttribute("data-state"));
  /** The text of every live region on the page that says something now: what a screen reader is told. */
  const spoken = () => [...document.querySelectorAll("[role=status], [role=alert], [role=log], [aria-live]")]
    .filter(el => el.getAttribute("aria-live") !== "off" && !el.parentElement?.closest("[role=status], [role=alert], [role=log], [aria-live]"))
    .map(el => el.textContent!.trim()).filter(Boolean);

  it.each([
    ["knocking", "", [], "Knock left for the admin's app", "Waiting to be let in"],
    ["knocked", "", ["Knock left for the admin's app"], "The admin's app answered", "Knock left for the admin's app"],
    ["answered", "", ["Knock left for the admin's app", "The admin's app answered"], "Let in: getting the group's keys", "The admin's app answered"],
    ["admitted", ALICE, ["Knock left for the admin's app", "The admin's app answered", "Let in: getting the group's keys"], "Connecting to the members", "Let in: getting the group's keys"],
  ] as const)("each join step says its state to a screen reader, and only the step just reached is said: %s", (stage, admin, done, current, said) => {
    // Knocked just now: the two-minute hint is not due.
    openGroup({ ...staged(stage, admin), createdAt: Date.now() });
    const items = within(screen.getByTestId("group-joining-steps")).getAllByRole("listitem");
    // The step under way is the current one; the ones reached say so in words, not only with a hidden ✓.
    expect(items.filter(li => li.getAttribute("aria-current") === "step").map(li => li.textContent)).toEqual([current]);
    expect(items.filter(li => li.textContent!.endsWith(" (done)")).map(li => li.textContent!.replace("✓", "").replace(" (done)", ""))).toEqual(done);
    // The card is no live region: one short line is, and Cancel joining is outside it.
    expect(screen.getByTestId("group-joining")).not.toHaveAttribute("role");
    expect(screen.getByTestId("group-joining-cancel").closest("[role=status], [aria-live]")).toBeNull();
    expect(spoken()).toEqual([said]);
  });

  it("a stage change is said once, as the step just reached, not the whole card again", () => {
    const view = openGroup({ ...staged("knocking"), profile: "community", createdAt: Date.now() });
    const said: string[][] = [spoken()];
    for (const stage of ["knocked", "answered", "admitted"] as const) {
      act(() => view.engine.update({ groups: [{ ...staged(stage, stage === "admitted" ? ALICE : ""), profile: "community", createdAt: Date.now() }] }));
      said.push(spoken());
    }
    expect(said).toEqual([["Waiting to be let in"], ["Knock sent to the group"], ["A member's app is answering"], ["Let in: getting the group's keys"]]);
  });

  it("a dead end or the two-minute hint is what the live line says", async () => {
    const view = openGroup(groupView({ profile: "community", createdAt: Date.now() - 2 * 60_000 + 400, canSend: false, invitation: { linkId: "", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked" } }));
    expect(spoken()).toEqual(["Knock sent to the group"]);
    await screen.findByTestId("group-joining-stale", {}, { timeout: 3_000 });
    expect(spoken()).toEqual(["Still no answer. If the link was replaced, ask for the new one."]);
    act(() => view.engine.update({ groups: [{ ...staged("replaced"), profile: "community" }] }));
    expect(spoken()).toEqual(["This link was replaced or turned off"]);
  });

  it.each([
    ["knocking", "", "Leaving a knock where the admin's app looks for one", ["current", "todo", "todo", "todo"]],
    ["knocked", "", "It happens once the admin's app is open", ["done", "current", "todo", "todo"]],
    ["answered", "", "The admin's app saw you knock and is connecting to you", ["done", "done", "current", "todo"]],
    // Let in: what is left is connecting to the members, which the chat itself shows next.
    ["admitted", ALICE, "getting the group's keys", ["done", "done", "done", "current"]],
  ] as const)("shows the join step by step: %s", (stage, admin, text, states) => {
    openGroup(staged(stage, admin));
    expect(screen.getByTestId("group-joining")).toHaveTextContent(text);
    expect(screen.getByTestId("group-joining-steps")).toHaveAttribute("data-stage", stage);
    expect(steps()).toEqual(states);
  });

  // In a Contrast theme the accent is gone: the step under way drew the same empty ring as the steps to come.
  it.each([["knocking", ""], ["knocked", ""], ["answered", ""], ["admitted", ALICE]] as const)("in forced colors the step under way, and only it, is filled with Highlight: %s", (stage, admin) => {
    openGroup({ ...staged(stage, admin), profile: "community" });
    const marked = within(screen.getByTestId("group-joining-steps")).getAllByRole("listitem")
      .map(li => li.querySelector("span[aria-hidden=true]")!).map(dot => ["forced-colors:forced-color-adjust-none", "forced-colors:bg-[color:Highlight]", "forced-colors:border-[color:Highlight]"].every(name => dot.classList.contains(name)));
    expect(marked).toEqual(steps().map(state => state === "current"));
  });

  it("with others knocking just before, says the admin's app may be busy letting them in, not that it must be opened", () => {
    const view = staged("knocked");
    openGroup({ ...view, invitation: { ...view.invitation!, othersKnocked: true } });
    expect(screen.getByTestId("group-joining")).toHaveTextContent("Others knocked too, so the admin's app may be busy letting them in. You can leave this page.");
    expect(screen.getByTestId("group-joining")).not.toHaveTextContent("It happens once the admin's app is open");
  });

  it("with others knocking, two minutes on: says the group lets people in a few at a time, not that the link may be dead", async () => {
    const view = staged("knocked");
    openGroup({ ...view, createdAt: Date.now() - 2 * 60_000 + 400, invitation: { ...view.invitation!, othersKnocked: true } });
    const hint = await screen.findByTestId("group-joining-stale", {}, { timeout: 3_000 });
    expect(hint).toHaveTextContent("Still waiting: the group lets people in a few at a time.");
    expect(screen.getByTestId("group-joining")).not.toHaveTextContent("link was replaced");
    expect(screen.getByTestId("group-joining-live")).toHaveTextContent("Still waiting: the group lets people in a few at a time.");
  });

  it("says the link was replaced or turned off, with no steps left to wait on", () => {
    openGroup({ ...staged("replaced"), profile: "community" });
    expect(screen.getByTestId("group-joining")).toHaveTextContent("This link was replaced or turned off");
    expect(screen.getByTestId("group-joining")).toHaveTextContent("Ask someone in the group for the current link, then open it.");
    expect(screen.queryByTestId("group-joining-steps")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-joining").querySelector(".animate-spin")).toBeNull();
    expect(screen.getByTestId("group-joining-cancel")).toBeInTheDocument();
  });

  it("in a community, says a member (any) is answering, then that it connects to the group", () => {
    const labels = () => within(screen.getByTestId("group-joining-steps")).getAllByRole("listitem").map(li => li.textContent);
    openGroup({ ...staged("answered"), profile: "community" });
    expect(screen.getByTestId("group-joining")).toHaveTextContent("A member is letting you in");
    expect(labels()).toEqual(["✓Knock sent to the group (done)", "✓A member's app is answering (done)", "Let in: getting the group's keys", "Connecting to the group"]);
    expect(steps()).toEqual(["done", "done", "current", "todo"]);
  });

  it("once in, says it is connecting to the members until one is reached", async () => {
    const joined = stored({ id: "event:1:joined", event: "joined", text: "You joined.", timestamp: Date.now() });
    const away = [members[0], member({ key: ALICE, nick: "Alice", role: "admin" })];
    openGroup(active({ members: away }), [joined]);
    expect(await screen.findByTestId("group-connecting")).toHaveTextContent("You're in. Messages go out once a member is reached.");
    expect(screen.getByTestId("group-members")).toHaveTextContent("2 members · 0 of 1 reachable");
    act(() => fakeEngine.update({ groups: [active({ members: [members[0], { ...away[1], online: true }] })] }));
    expect(screen.queryByTestId("group-connecting")).not.toBeInTheDocument();
  });

  it("a member of long standing whose members are away is not told it is connecting", async () => {
    const joined = stored({ id: "event:1:joined", event: "joined", text: "You joined.", timestamp: Date.now() - 60 * 60_000 });
    openGroup(active({ members: [members[0], member({ key: ALICE, nick: "Alice", role: "admin" })] }), [joined]);
    expect(await screen.findByTestId("group-members")).toHaveTextContent("0 of 1 reachable");
    expect(screen.queryByTestId("group-connecting")).not.toBeInTheDocument();
  });

  it("cancels the join: forgets the group and goes back to the chat list", async () => {
    const { user, engine } = openGroup(viaLink(""));
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-joining-cancel"));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
    expect(screen.getByText("Chat list")).toBeInTheDocument();
  });

  /** A phone's shell: one screen at a time, the chat list mounted but hidden until home shows (App's mobile layout). */
  function PhoneList() {
    return <div hidden={useLocation().pathname !== "/"}><Sidebar /></div>;
  }

  it.each([["a desktop", false], ["a phone", true]] as const)(
    "Cancel joining from the keyboard hands the focus to the next row of the list, or to New after the last, on %s", async (_, phone) => {
    // It was left on the page's body once home: the next Tab started again from the top, and nothing was said.
    if (phone) {
      // As a browser does: a hidden element (the list, while the group's page fills the screen) takes no focus.
      const focus = HTMLElement.prototype.focus;
      vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) { if (!this.closest("[hidden]")) focus.call(this, options); });
    }
    const joiningOne = viaLink("");
    const other = active({ id: "group-2", name: "Others" });
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    for (const [groups, next] of [[[joiningOne, other], "group-2"], [[joiningOne], undefined]] as const) {
      fakeEngine.update({ groups: [...groups] });
      const { user, engine, unmount } = renderApp(<UpdateProvider>{phone ? <PhoneList /> : <Sidebar />}<Routes>
        <Route path="/" element={<p>Chat list</p>} />
        <Route path="/group/:groupId" element={<GroupChat />} />
      </Routes></UpdateProvider>, { route: "/group/group-1" });
      engine.on("forgetGroup", () => { fakeEngine.update({ groups: groups.slice(1) }); });
      screen.getByTestId("group-joining-cancel").focus();
      await user.keyboard("{Enter}");
      expect(engine.callsTo("forgetGroup").slice(-1)).toEqual([{ groupId: "group-1" }]);
      expect(await screen.findByText("Chat list")).toBeInTheDocument();
      await vi.waitFor(() => expect(screen.queryAllByTestId("group-row").map(r => r.dataset.group)).toEqual(next ? [next] : []));
      const row = next && screen.getAllByTestId("group-row").find(r => r.dataset.group === next)!;
      await vi.waitFor(() => expect(row ? within(row).getByTestId("group-row-open") : screen.getByTestId("sidebar-new-chat")).toHaveFocus());
      unmount();
    }
  });
});

describe("GroupChat: out of the group", () => {
  it.each([
    ["removed", "You were removed from this group", "You were removed from this group"],
    ["left", "You left this group", "You left this group"],
    // In a few words; the engine's own English (which fork) is not the line.
    ["forked", "The membership history forked. Membership changes are halted; the admin must re-form the group.", "Group changes are paused. The admin must re-form the group."],
  ] as const)("says why when %s, and cannot send", async (status, reason, said) => {
    const { user } = openGroup(active({ status, statusReason: reason, canSend: false }));
    expect(screen.getByTestId("group-chat")).toHaveAttribute("data-status", status);
    expect(screen.getByTestId("group-notice")).toHaveTextContent(said);
    expect(screen.getByTestId("group-members")).toHaveTextContent(said);
    expect(composer()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    // Nothing to leave; only forgetting it here is left.
    await user.click(screen.getByTestId("group-options"));
    expect(screen.queryByTestId("group-leave")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-forget")).toBeInTheDocument();
  });

  it("removed while typing: the focus goes to the line that says so, not to the page, as the field turns off under it", async () => {
    const { user } = openGroup(active());
    await user.click(composer());
    expect(composer()).toHaveFocus();
    act(() => fakeEngine.update({ groups: [active({ status: "removed", statusReason: "You were removed from this group", canSend: false })] }));
    expect(composer()).toBeDisabled();
    expect(screen.getByTestId("group-notice")).toHaveFocus();
  });

  // agents#1739: a private group past 16 turns its composer off for a moment on every join, leave or removal. The focus
  // went to ⋮ and stayed there: "lo there" opened its menu instead of going into the message.
  it("off for a moment on a group still active: the focus stays in the field and the next keys go into the message", async () => {
    for (const profile of ["mesh", "community"] as const) {
      const { user, unmount } = openGroup(active({ profile }));
      await user.click(composer());
      // The draft is the group's: the first round's text is still there.
      await user.clear(composer());
      await user.keyboard("hel");
      act(() => fakeEngine.update({ groups: [active({ profile, canSend: false })] }));
      act(() => fakeEngine.update({ groups: [active({ profile })] }));
      expect(composer(), profile).toHaveFocus();
      await user.keyboard("lo there");
      expect(composer()).toHaveValue("hello there");
      expect(screen.queryByTestId("group-options-menu")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("the composer turned off while the focus is elsewhere leaves the focus where it is", async () => {
    const { user } = openGroup(active());
    await user.click(screen.getByTestId("group-options"));
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("group-options")).toHaveFocus();
    act(() => fakeEngine.update({ groups: [active({ status: "removed", statusReason: "You were removed from this group", canSend: false })] }));
    expect(screen.getByTestId("group-options")).toHaveFocus();
  });

  it("says how to come back when removed from a community, and a line when back in", async () => {
    openGroup(active({ profile: "community", status: "removed", statusReason: "You were removed from this group", canSend: false }),
      [stored({ id: "event:4:joined::1", event: "joined", text: "You joined again" })]);
    expect(screen.getByTestId("group-notice")).toHaveTextContent("You were removed. Open the group's link to join again.");
    expect(composer()).toBeDisabled();
    expect(await screen.findByText("You joined again.")).toBeInTheDocument();
  });

  // Removed from a community, the link opened again and nobody there yet: the engine lists the group as it was kept,
  // with the knock beside it.
  const knockingAgain = (stage: GroupJoinStage = "knocked") => active({ profile: "community", status: "removed", statusReason: "You were removed from this group", canSend: false,
    invitation: { linkId: "entry-1", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage } });

  it("removed from a community and knocking again: the history kept stays readable, under a line that says it waits", async () => {
    const { user } = openGroup(knockingAgain(), [stored({ id: "g1", text: "said before I was removed" })]);
    expect(await screen.findByText("said before I was removed")).toBeInTheDocument();
    // No join card over the history: that is a first join's.
    expect(screen.queryByTestId("group-joining")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-chat")).toHaveAttribute("data-status", "removed");
    const notice = screen.getByTestId("group-notice");
    expect(notice).toHaveTextContent("Waiting to be let in" + "It happens once a member's app is open. You can leave this page.");
    expect(notice).not.toHaveTextContent("Open the group's link to join again");
    // The header still says what the group is to me, not "Invitation from a contact".
    expect(screen.getByTestId("group-members")).toHaveTextContent("You were removed from this group");
    expect(composer()).toBeDisabled();
    // Its menu is the group's, the search among it.
    await user.click(screen.getByTestId("group-options"));
    expect(screen.getByTestId("chat-search-open")).toBeInTheDocument();
    expect(screen.getByTestId("group-forget")).toBeInTheDocument();
  });

  it("removed from a community and knocking again: says when a member is letting it in", () => {
    openGroup(knockingAgain("answered"));
    expect(screen.getByTestId("group-notice")).toHaveTextContent("A member is letting you in" + "A member's app saw you knock and is connecting to you. You are in in a moment.");
  });

  it("removed from a community and knocking again: Cancel joining stops the knock and keeps the group and its history", async () => {
    const { user, engine } = openGroup(knockingAgain(), [stored({ id: "g1", text: "said before I was removed" })]);
    engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: [{ ...knockingAgain(), invitation: undefined }] }); });
    await user.click(within(screen.getByTestId("group-notice")).getByRole("button", { name: "Cancel joining" }));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(engine.callsTo("forgetGroup")).toEqual([]);
    // Still on the group, as it was before the link was opened.
    expect(screen.queryByText("Chat list")).not.toBeInTheDocument();
    expect(await screen.findByText("You were removed. Open the group's link to join again.")).toBeInTheDocument();
    expect(screen.getByText("said before I was removed")).toBeInTheDocument();
  });

  it("removed from a community and knocking again: after two minutes of the knock, says the link may have been replaced", () => {
    // Kept a month: timed from when the knock started, not from the group's creation.
    const kept = (since: number) => ({ ...knockingAgain(), createdAt: Date.now() - 30 * 86_400_000,
      invitation: { ...knockingAgain().invitation!, since } });
    const view = openGroup(kept(Date.now() - 60_000));
    expect(screen.queryByTestId("group-joining-stale")).not.toBeInTheDocument();
    act(() => view.engine.update({ groups: [kept(Date.now() - 2 * 60_000 - 1000)] }));
    expect(within(screen.getByTestId("group-notice")).getByTestId("group-joining-stale")).toHaveTextContent("Still no answer. If the link was replaced, ask for the new one.");
  });

  it("removed from a community and knocking again: Cancel joining hands the focus to the group's ⋮", async () => {
    const { user, engine } = openGroup(knockingAgain());
    engine.on("declineGroupInvitation", () => { fakeEngine.update({ groups: [{ ...knockingAgain(), invitation: undefined }] }); });
    within(screen.getByTestId("group-notice")).getByRole("button", { name: "Cancel joining" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("You were removed. Open the group's link to join again.")).toBeInTheDocument();
    expect(screen.getByTestId("group-options")).toHaveFocus();
  });

  it("removed from a community and knocking again: Try again on a link nobody answered keeps the focus on the notice's Cancel joining", async () => {
    // Try again goes once the knock starts again: the focus went with it, to the page.
    const unanswered = () => ({ ...knockingAgain(), invitation: { ...knockingAgain().invitation!, unanswered: true } });
    const { user, engine } = openGroup(unanswered());
    engine.on("acceptGroupInvitation", () => { fakeEngine.update({ groups: [knockingAgain()] }); });
    within(screen.getByTestId("group-notice")).getByTestId("group-link-retry").focus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("acceptGroupInvitation")).toEqual([{ groupId: "group-1" }]);
    expect(screen.queryByTestId("group-link-retry")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-rejoin-cancel")).toHaveFocus();
  });

  // On a phone, beside both buttons, the line was squeezed to what they left: 78 px in Spanish on a 375 px screen, 23 px
  // on a 320 px one (Chromium, the app's CSS). The row wraps, the line keeps a 12rem basis, and the buttons go under it together.
  it("removed from a community and knocking again: on a phone the line nobody answered keeps its width, Try again and Cancel joining go under it together", () => {
    openGroup({ ...knockingAgain(), invitation: { ...knockingAgain().invitation!, unanswered: true } });
    const notice = screen.getByTestId("group-notice"), line = within(notice).getByTestId("group-rejoin-line");
    expect(line).toHaveTextContent("This link did not answer");
    const row = line.parentElement!;
    expect(row).toHaveClass("flex", "flex-wrap");
    expect(line).toHaveClass("flex-[1_1_12rem]");
    const buttons = within(notice).getByTestId("group-link-retry").parentElement!;
    expect(buttons.parentElement).toBe(row);
    expect(buttons).toHaveClass("flex", "flex-wrap");
    expect(within(buttons).getByTestId("group-rejoin-cancel")).toBeInTheDocument();
  });

  it("removed from a community and knocking again: a cancel the engine refuses is said, and the knock goes on", async () => {
    const { user, engine } = openGroup(knockingAgain());
    engine.on("declineGroupInvitation", () => { throw new Error("No invitation to decline"); });
    await user.click(within(screen.getByTestId("group-notice")).getByRole("button", { name: "Cancel joining" }));
    expect(await within(screen.getByTestId("group-notice")).findByRole("alert")).toBeInTheDocument();
    expect(within(screen.getByTestId("group-notice")).getByTestId("group-rejoin-cancel")).toBeInTheDocument();
  });

  // The whole notice was the live region: each step read its title, its body and Cancel joining again.
  it("removed from a community and knocking again: one hidden line says each step, not the notice and its button", () => {
    // Knocking since now: not yet the two-minute line.
    const at = (stage: GroupJoinStage) => ({ ...knockingAgain(stage), invitation: { ...knockingAgain(stage).invitation!, since: Date.now() } });
    const view = openGroup(at("knocking"));
    const notice = screen.getByTestId("group-notice");
    expect(notice).not.toHaveAttribute("role");
    const live = within(notice).getByTestId("group-rejoin-live");
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveTextContent("Waiting to be let in");
    for (const [stage, said] of [["knocked", "Knock sent to the group"], ["answered", "A member's app is answering"]] as const) {
      act(() => view.engine.update({ groups: [at(stage)] }));
      expect(screen.getByTestId("group-rejoin-live")).toBe(live);
      expect(live.textContent).toBe(said);
    }
    for (const region of document.querySelectorAll("[role=status], [role=alert], [aria-live]")) expect(region.querySelector("button")).toBeNull();
  });

  // The timeline's "You are now the admin" is an event, which the message announcer leaves out.
  it("says once that I am now the admin when the role comes to me while the group is open", () => {
    const view = openGroup(active());
    expect(screen.getByTestId("group-role-live")).toBeEmptyDOMElement();
    const mine = active({ isAdmin: true, members: members.map(m => ({ ...m, role: m.me ? "admin" as const : "member" as const })) });
    act(() => view.engine.update({ groups: [mine] }));
    expect(screen.getByTestId("group-role-live")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("group-role-live")).toHaveTextContent("You are now the admin");
  });

  it("says nothing of the admin role for a group opened with it already mine", () => {
    openGroup(active({ isAdmin: true }));
    expect(screen.getByTestId("group-role-live")).toBeEmptyDOMElement();
  });

  it("names the status when the engine gave no reason, in the notice too", () => {
    openGroup(active({ status: "left", canSend: false }));
    expect(screen.getByTestId("group-members")).toHaveTextContent("left");
    expect(screen.getByTestId("group-notice")).toHaveTextContent("left");
  });

  it.each([
    ["removed", "You were removed from this group", "Removeram você deste grupo"],
    ["forked", "Member 3r69cgd5 holds a different membership history for epoch 4. Membership changes are halted; the admin must re-form the group.",
      "As mudanças no grupo estão pausadas. O admin precisa recriar o grupo."],
    ["lost", "Two members let people in at the same moment and yours did not count. Asking to be let in again…",
      "Dois membros deixaram pessoas entrar ao mesmo tempo. Pedindo para entrar de novo…"],
  ] as const)("says why when %s in the app's language, not in the engine's English", (status, reason, said) => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [active({ status, statusReason: reason, canSend: false })] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    expect(screen.getByTestId("group-notice")).toHaveTextContent(said);
    expect(screen.getByTestId("group-members")).toHaveTextContent(said);
  });

  it("disables the composer when the engine says it cannot send, even while active", () => {
    openGroup(active({ canSend: false }));
    expect(composer()).toBeDisabled();
  });
});

describe("GroupChat: the options menu", () => {
  it("offers a member no admin controls", async () => {
    const { user } = openGroup(active());
    await user.click(screen.getByTestId("group-options"));
    const menu = screen.getByTestId("group-options-menu");
    expect(within(menu).getByRole("button", { name: "Members…" })).toBeInTheDocument();
    expect(within(menu).queryByTestId("group-rotate")).not.toBeInTheDocument();
    expect(within(menu).getByTestId("group-leave")).toBeInTheDocument();
  });

  it("lets the admin rotate the keys", async () => {
    const { user, engine } = openGroup(active({ isAdmin: true }));
    engine.on("rotateGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-rotate"));
    expect(engine.callsTo("rotateGroup")).toEqual([{ groupId: "group-1" }]);
    expect(screen.queryByTestId("group-options-menu")).not.toBeInTheDocument();
  });

  it("shows what the engine refused", async () => {
    const { user, engine } = openGroup(active({ isAdmin: true }));
    engine.on("rotateGroup", () => { throw new Error("Bob is not reachable"); });
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-rotate"));
    expect(await screen.findByTestId("group-notice")).toHaveTextContent("Bob is not reachable");
  });

  // Each rotation is a commit of its own (a fresh epoch every member fetches): a second press while the first is still
  // going must not sign a second one.
  describe("while a rotation is still going", () => {
    const pending = (engine: typeof fakeEngine) => {
      const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
      engine.on("rotateGroup", () => new Promise<void>((resolve, reject) => { calls.push({ resolve, reject }); }));
      return calls;
    };
    const rotateRow = async (user: ReturnType<typeof openGroup>["user"]) => {
      await user.click(screen.getByTestId("group-options"));
      return within(screen.getByTestId("group-options-menu")).getByTestId("group-rotate");
    };

    it("Rotate keys is busy and a second press sends nothing; once done it can be pressed again", async () => {
      const { user, engine } = openGroup(active({ isAdmin: true }));
      const calls = pending(engine);
      await user.click(await rotateRow(user));
      const again = await rotateRow(user);
      await user.click(again);
      expect(engine.callsTo("rotateGroup")).toHaveLength(1);
      expect(again).toHaveAttribute("aria-disabled", "true");
      expect(again).toHaveAttribute("aria-busy", "true");
      // Busy, not disabled: the row keeps the focus it has and its place in the menu's arrow keys.
      expect(again).not.toBeDisabled();
      again.focus();
      await user.keyboard("{Enter}");
      expect(engine.callsTo("rotateGroup")).toHaveLength(1);
      expect(again).toHaveFocus();
      await act(async () => calls[0]!.resolve());
      expect(again).not.toHaveAttribute("aria-disabled");
      await user.click(again);
      expect(engine.callsTo("rotateGroup")).toHaveLength(2);
    });

    // The menu closes at the press: a polite line says it started and, once done, that it is (the timeline's event line is
    // not read out); the busy row says why it does nothing.
    it("says it is rotating, on the busy row and in a live line, then that it is done", async () => {
      const { user, engine } = openGroup(active({ isAdmin: true }));
      const calls = pending(engine);
      // There before the press, and silent, so its words are read when they come.
      expect(screen.getByTestId("group-rotate-live")).toBeEmptyDOMElement();
      await user.click(await rotateRow(user));
      expect(screen.getByTestId("group-rotate-live")).toHaveAttribute("role", "status");
      expect(screen.getByTestId("group-rotate-live")).toHaveTextContent("Rotating keys…");
      // Seen while it goes: the row saying so is in a closed menu.
      expect(screen.getByTestId("group-rotate-live")).not.toHaveClass("sr-only");
      expect(await rotateRow(user)).toHaveTextContent("Rotating keys…");
      await user.keyboard("{Escape}");
      await act(async () => calls[0]!.resolve());
      expect(screen.getByTestId("group-rotate-live")).toHaveTextContent("Keys rotated: members get the new keys");
      // Once done, the timeline's event line shows it.
      expect(screen.getByTestId("group-rotate-live")).toHaveClass("sr-only");
      expect(await rotateRow(user)).toHaveTextContent(/^Rotate keys$/);
    });

    it("a refused second rotation does not leave the first one's done line", async () => {
      const { user, engine } = openGroup(active({ isAdmin: true }));
      const calls = pending(engine);
      await user.click(await rotateRow(user));
      await act(async () => calls[0]!.resolve());
      expect(screen.getByTestId("group-rotate-live")).toHaveTextContent("Keys rotated: members get the new keys");
      await user.click(await rotateRow(user));
      await act(async () => calls[1]!.reject(new Error("Bob is not reachable")));
      expect(await screen.findByTestId("group-notice")).toHaveTextContent("Bob is not reachable");
      expect(screen.getByTestId("group-rotate-live")).toBeEmptyDOMElement();
    });

    it("a refused rotation says why and lets it be pressed again", async () => {
      const { user, engine } = openGroup(active({ isAdmin: true }));
      const calls = pending(engine);
      await user.click(await rotateRow(user));
      await act(async () => calls[0]!.reject(new Error("Bob is not reachable")));
      expect(await screen.findByTestId("group-notice")).toHaveTextContent("Bob is not reachable");
      // Said once, by the notice: not "rotated" too.
      expect(screen.getByTestId("group-rotate-live")).toBeEmptyDOMElement();
      const again = await rotateRow(user);
      expect(again).not.toHaveAttribute("aria-disabled");
      await user.click(again);
      expect(engine.callsTo("rotateGroup")).toHaveLength(2);
    });
  });

  // One page for every group (Root.tsx): a refusal in one group's notice is about that group, not the next one opened.
  describe("a refusal, then another group opened", () => {
    const other = (patch: Partial<GroupView> = {}) => active({ id: "group-2", name: "Others", isAdmin: true, ...patch });
    function Go() {
      const navigate = useNavigate();
      return <><button onClick={() => navigate("/group/group-1")}>one</button><button onClick={() => navigate("/group/group-2")}>two</button></>;
    }
    const open = (second: GroupView) => {
      fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
      fakeEngine.update({ groups: [active({ isAdmin: true }), second] });
      return renderApp(<><Go /><Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes></>, { route: "/group/group-1" });
    };
    const rotate = async (user: ReturnType<typeof open>["user"]) => {
      await user.click(screen.getByTestId("group-options"));
      await user.click(screen.getByTestId("group-rotate"));
    };

    it.each([
      ["Rotate keys", "rotateGroup", rotate],
      ["Share link", "enableGroupLink", async (user: ReturnType<typeof open>["user"]) => { await user.click(screen.getByTestId("group-share")); }],
    ] as const)("%s refused in one group says nothing in the next", async (_, method, press) => {
      const { user, engine } = open(other());
      engine.on(method, () => { throw new Error("Bob is not reachable"); });
      await press(user);
      expect(await screen.findByTestId("group-notice")).toHaveTextContent("Bob is not reachable");
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      expect(screen.getByTestId("group-name")).toHaveTextContent("Others");
      expect(screen.queryByTestId("group-notice")).not.toBeInTheDocument();
      // Back in the first group, it is gone there too: the next refusal is said again by its own action.
      await act(async () => screen.getByRole("button", { name: "one" }).click());
      expect(screen.queryByTestId("group-notice")).not.toBeInTheDocument();
    });

    it("a group I was removed from keeps its own line", async () => {
      const { user, engine } = open(other({ status: "removed", statusReason: "You were removed from this group", canSend: false, isAdmin: false }));
      engine.on("rotateGroup", () => { throw new Error("Bob is not reachable"); });
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      const removed = screen.getByTestId("group-notice").textContent;
      await act(async () => screen.getByRole("button", { name: "one" }).click());
      await rotate(user);
      expect(await screen.findByTestId("group-notice")).toHaveTextContent("Bob is not reachable");
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      expect(screen.getByTestId("group-notice")).toHaveTextContent(removed!);
      expect(screen.getByTestId("group-notice")).not.toHaveTextContent("Bob is not reachable");
    });

    it("a refusal that comes after the group was left is not said in the one open now", async () => {
      const { user, engine } = open(other());
      let refuse: (e: Error) => void = () => {};
      engine.on("rotateGroup", () => new Promise((_, reject) => { refuse = reject; }));
      await rotate(user);
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      await act(async () => refuse(new Error("Bob is not reachable")));
      expect(screen.getByTestId("group-name")).toHaveTextContent("Others");
      expect(screen.queryByTestId("group-notice")).not.toBeInTheDocument();
    });

    it("a rotation done while another group was open is not said on coming back", async () => {
      const { user, engine } = open(other());
      let done = () => {};
      engine.on("rotateGroup", () => new Promise<void>(resolve => { done = resolve; }));
      await rotate(user);
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      await act(async () => done());
      expect(screen.getByTestId("group-rotate-live")).toBeEmptyDOMElement();
      await act(async () => screen.getByRole("button", { name: "one" }).click());
      expect(screen.getByTestId("group-rotate-live")).toBeEmptyDOMElement();
    });

    it("a rotation still going in one group leaves Rotate keys free in the next", async () => {
      const { user, engine } = open(other());
      engine.on("rotateGroup", () => new Promise<void>(() => {}));
      await rotate(user);
      await act(async () => screen.getByRole("button", { name: "two" }).click());
      await user.click(screen.getByTestId("group-options"));
      const row = within(screen.getByTestId("group-options-menu")).getByTestId("group-rotate");
      expect(row).not.toHaveAttribute("aria-disabled");
      await user.click(row);
      expect(engine.callsTo("rotateGroup")).toEqual([{ groupId: "group-1" }, { groupId: "group-2" }]);
    });
  });

  it("deletes the group from this device only after confirming, and says it leaves the group", async () => {
    const { user, engine } = openGroup(active());
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    // The name is a <bdi> of its own: read as text, as the testing library's accessible name puts a space after it.
    expect(within(dialog).getByRole("heading")).toHaveTextContent("Delete Friends?");
    expect(dialog).toHaveTextContent("Deleting the group from this device also leaves it.");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(engine.callsTo("forgetGroup")).toEqual([]);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete from this device" }));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it.each([["Leave", "group-leave", "leaveGroup"], ["Delete from this device", "group-forget", "forgetGroup"]] as const)(
    "%s from the keyboard hands the focus to the next row of the list, or to New after the last", async (_, item, method) => {
    // It was left on the page's body once home: the next Tab started again from the top.
    const mine = active({ members: [member({ key: ME, me: true, online: true }), member({ key: ALICE, nick: "Alice", role: "admin", online: true })] });
    const other = { ...mine, id: "group-2", name: "Others" };
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    for (const [groups, next] of [[[mine, other], "group-2"], [[mine], undefined]] as const) {
      fakeEngine.update({ groups: [...groups] });
      const { user, engine, unmount } = renderApp(<UpdateProvider><Sidebar /><Routes>
        <Route path="/" element={<p>Chat list</p>} />
        <Route path="/group/:groupId" element={<GroupChat />} />
      </Routes></UpdateProvider>, { route: "/group/group-1" });
      engine.on(method, () => { fakeEngine.update({ groups: groups.slice(1) }); });
      screen.getByTestId("group-options").focus();
      await user.keyboard("{Enter}");
      screen.getByTestId(item).focus();
      await user.keyboard("{Enter}");
      within(screen.getByTestId("group-leave-dialog")).getByTestId("group-leave-confirm").focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByText("Chat list")).toBeInTheDocument();
      const row = next && screen.getAllByTestId("group-row").find(r => r.dataset.group === next)!;
      await vi.waitFor(() => expect(row ? within(row).getByTestId("group-row-open") : screen.getByTestId("sidebar-new-chat")).toHaveFocus());
      unmount();
    }
  });

  it("keeps the admin from deleting the group while no member is online to become admin", async () => {
    const { user, engine } = openGroup(active({ isAdmin: true, members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: BOB, nick: "Bob" })] }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Nobody is online to become admin" + "Make someone admin, or wait for a member.");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
    expect(engine.callsTo("forgetGroup")).toEqual([]);
  });

  it("tells the admin of a private group with a working link that it stops working when they leave", async () => {
    const { user } = openGroup(active({ isAdmin: true, entryLink: "https://app.ghostly.tools/#/join/group2/g/k", members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: ALICE, nick: "Alice", online: true })] }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-leave"));
    expect(within(screen.getByRole("dialog")).getByTestId("group-leave-successor"))
      .toHaveTextContent("You are the admin: Alice becomes the admin when you leave. The link shared so far stops working. Alice can share a new one.");
  });

  it("tells the admin who becomes admin when they delete the group, and stays when the engine refuses", async () => {
    const { user, engine } = openGroup(active({ isAdmin: true, members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: ALICE, nick: "Alice", online: true })] }));
    engine.on("forgetGroup", () => { throw new Error("Nobody is online to take over"); });
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("group-leave-successor")).toHaveTextContent("You are the admin: Alice becomes the admin when you leave.");
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Nobody is online to take over");
    expect(screen.getByTestId("group-chat")).toBeInTheDocument();
  });

  it("deletes a group it is no longer in in a group's words: nothing to leave, and no contact's copy", async () => {
    const { user, engine } = openGroup(active({ status: "removed", canSend: false }));
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete \u2068Friends\u2069?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("The group and its history go from this device.");
    expect(dialog).not.toHaveTextContent("contact");
    await user.click(within(dialog).getByRole("button", { name: "Delete from this device" }));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
  });

  it.each(["removed", "left"] as const)(
    "Delete from the keyboard on a %s group's page hands the focus to the next row of the list, or to New after the last", async status => {
    // The ⋮ the dialog gives it back to goes with the page: it was left on the page's body once home.
    const gone = active({ status, canSend: false });
    const other = active({ id: "group-2", name: "Others" });
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    for (const [groups, next] of [[[gone, other], "group-2"], [[gone], undefined]] as const) {
      fakeEngine.update({ groups: [...groups] });
      const { user, engine, unmount } = renderApp(<UpdateProvider><Sidebar /><Routes>
        <Route path="/" element={<p>Chat list</p>} />
        <Route path="/group/:groupId" element={<GroupChat />} />
      </Routes></UpdateProvider>, { route: "/group/group-1" });
      engine.on("forgetGroup", () => { fakeEngine.update({ groups: groups.slice(1) }); });
      screen.getByTestId("group-options").focus();
      await user.keyboard("{Enter}");
      screen.getByTestId("group-forget").focus();
      await user.keyboard("{Enter}");
      within(screen.getByRole("dialog")).getByRole("button", { name: "Delete from this device" }).focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByText("Chat list")).toBeInTheDocument();
      const row = next && screen.getAllByTestId("group-row").find(r => r.dataset.group === next)!;
      await vi.waitFor(() => expect(row ? within(row).getByTestId("group-row-open") : screen.getByTestId("sidebar-new-chat")).toHaveFocus());
      unmount();
    }
  });

  it("deleting an invitation says its sender is told it was declined", async () => {
    const { user } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Ana", admin: ALICE, members: 3, accepted: false } }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete \u2068Friends\u2069?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("The invitation goes from this device. \u2068Ana\u2069 is told you declined.");
    expect(dialog).not.toHaveTextContent("Your contact");
  });

  it("deleting an invitation that was taken back says nobody is told", async () => {
    const { user } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Ana", admin: ALICE, members: 3, accepted: false, takenBack: true } }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The invitation goes from this device. It was taken back, so nobody is told.");
    expect(dialog).not.toHaveTextContent("declined");
  });

  it("deleting an invitation back into a group whose history is kept here says that history goes too", async () => {
    // Removed earlier, invited again: Delete takes the kept group with the invitation (Decline would keep it).
    const { user, engine } = openGroup(groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Ana", admin: ALICE, members: 3, accepted: false } }),
      [stored({ id: "m1", member: ALICE, text: "from before" })]);
    engine.on("forgetGroup", () => undefined);
    expect(await screen.findByText("from before")).toBeInTheDocument();
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The invitation and the group's history go from this device. \u2068Ana\u2069 is told you declined.");
    await user.click(within(dialog).getByRole("button", { name: "Delete from this device" }));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
  });

  it("deleting a community I knock to get back into says the group and its history go", async () => {
    const { user } = openGroup(active({ profile: "community", status: "removed", canSend: false,
      invitation: { linkId: "entry-1", contact: "", admin: "", members: 0, accepted: true, viaLink: true, stage: "knocked" } }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The group and its history go from this device.");
    expect(dialog).not.toHaveTextContent("declined");
  });

  it("says that deleting a community leaves it, and how to come back", async () => {
    const { user, engine } = openGroup(active({ profile: "community", community: { hub: false, hubs: 1, connected: 1 } }));
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading")).toHaveTextContent("Delete Friends?");
    expect(dialog).toHaveTextContent("Deleting the group from this device also leaves it.");
    expect(dialog).toHaveTextContent("to come back, open the group's link again");
    // A community is no chat with a contact: none of the chat dialog's words.
    expect(dialog).not.toHaveTextContent("contact");
    await user.click(within(dialog).getByRole("button", { name: "Delete from this device" }));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it("tells a community's admin who becomes admin when they delete it", async () => {
    const { user } = openGroup(active({ profile: "community", isAdmin: true, community: { hub: false, hubs: 1, connected: 1 },
      members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: BOB, nick: "Bob" }), member({ key: ALICE, nick: "Alice", online: true })] }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    expect(within(screen.getByRole("dialog")).getByTestId("group-leave-successor")).toHaveTextContent("You are the admin: Alice becomes the admin when you leave.");
  });

  it("tells a community's admin when joiners through the link never answer, and asks before replacing the link", async () => {
    // Every other New link asks first: the link shared so far, wherever it was posted, stops letting people in.
    const entryLink = "ghostly://c/group-1";
    const { user, engine } = openGroup(active({ profile: "community", isAdmin: true, entryLink, community: { hub: true, hubs: 1, connected: 0, unansweredKnocks: 16 } }));
    engine.on("enableGroupLink", () => ({ link: entryLink }));
    expect(screen.getByTestId("group-knocks-unanswered")).toHaveTextContent("People opening the link may not be getting in");
    expect(screen.getByTestId("group-knocks-reset")).toHaveClass("touch:min-h-11", "touch:px-3");
    await user.click(screen.getByTestId("group-knocks-reset"));
    expect(screen.getByTestId("group-link-ask-dialog")).toHaveAttribute("data-kind", "reset");
    expect(engine.callsTo("enableGroupLink")).toEqual([]);
    await user.click(screen.getByTestId("group-link-ask-confirm"));
    expect(engine.callsTo("enableGroupLink")).toEqual([{ groupId: "group-1", reset: true }]);
    // The new link is to share again: its sheet opens.
    expect(await screen.findByTestId("group-share-dialog")).toBeInTheDocument();
  });

  it("keeps the link when the unanswered joiners' New link question is cancelled", async () => {
    const { user, engine } = openGroup(active({ profile: "community", isAdmin: true, entryLink: "ghostly://c/group-1", community: { hub: true, hubs: 1, connected: 0, unansweredKnocks: 16 } }));
    engine.on("enableGroupLink", () => ({ link: "ghostly://c/group-1" }));
    await user.click(screen.getByTestId("group-knocks-reset"));
    await user.click(within(screen.getByTestId("group-link-ask-dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("group-link-ask-dialog")).toBeNull();
    expect(engine.callsTo("enableGroupLink")).toEqual([]);
    expect(screen.queryByTestId("group-share-dialog")).toBeNull();
  });

  it("replaces the link once when the unanswered joiners' New link is pressed again while it works", async () => {
    // A reset seals a fresh key to every member, a slice at a time: the button is pressed again before it ends.
    const entryLink = "ghostly://c/group-1";
    const { user, engine } = openGroup(active({ profile: "community", isAdmin: true, entryLink, community: { hub: true, hubs: 1, connected: 0, unansweredKnocks: 16 } }));
    let done = () => {};
    engine.on("enableGroupLink", () => new Promise(resolve => { done = () => resolve({ link: entryLink }); }));
    await user.click(screen.getByTestId("group-knocks-reset"));
    await user.click(screen.getByTestId("group-link-ask-confirm"));
    await user.click(screen.getByTestId("group-knocks-reset"));
    // Pressed while it works, it asks nothing again.
    expect(screen.queryByTestId("group-link-ask-dialog")).toBeNull();
    expect(engine.callsTo("enableGroupLink")).toEqual([{ groupId: "group-1", reset: true }]);
    expect(screen.getByTestId("group-knocks-reset")).toHaveAttribute("aria-busy", "true");
    await act(async () => { done(); });
    expect(await screen.findByTestId("group-share-dialog")).toBeInTheDocument();
  });

  it("says nothing of unanswered joiners to a member, or with none", async () => {
    openGroup(active({ profile: "community", community: { hub: true, hubs: 1, connected: 0, unansweredKnocks: 16 } }));
    expect(screen.queryByTestId("group-knocks-unanswered")).toBeNull();
  });

  it("deletes a community nobody is connected to anyway, and says the others still list the person", async () => {
    // Members who never open the app again kept it here for good: Delete was greyed while nobody could take the leave.
    const { user, engine } = openGroup(active({ profile: "community", community: { hub: false, hubs: 0, connected: 0 } }));
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByTestId("leave-blocked")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("leave-unsaid")).toHaveTextContent("Nobody is online to take your leave" + "It goes from this device anyway. The others will still list you as a member.");
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it("keeps a community's admin from deleting it while nobody is connected, and says what works with nobody there", async () => {
    // Members who never come back: "Try again in a moment" waited for good, while removing them, or making one admin
    // (a member's delete goes ahead unsaid), works with nobody connected.
    const { user, engine } = openGroup(active({ profile: "community", isAdmin: true, community: { hub: false, hubs: 0, connected: 0 },
      members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: BOB, nick: "Bob" })] }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("leave-blocked")).toHaveTextContent("Nobody is online to take your leave"
      + "Wait for a member to be online, or remove the members first, or make one of them admin.");
    expect(within(dialog).queryByTestId("leave-unsaid")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
    expect(engine.callsTo("forgetGroup")).toEqual([]);
  });

  it("keeps a member from leaving a community while nobody is connected: only Delete goes ahead unsaid", async () => {
    const { user } = openGroup(active({ profile: "community", community: { hub: false, hubs: 0, connected: 0 } }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-leave"));
    const dialog = screen.getByTestId("group-leave-dialog");
    expect(within(dialog).getByTestId("leave-blocked")).toHaveTextContent("Nobody is online to take your leave" + "Try again in a moment.");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
  });

  it("keeps a community whose delete was refused, and says why in the dialog", async () => {
    const { user, engine } = openGroup(active({ profile: "community", community: { hub: false, hubs: 1, connected: 1 } }));
    engine.on("forgetGroup", () => { throw new Error("Nobody in the group is connected right now to take your leave. Try again in a moment."); });
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete from this device" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Nobody is online to take your leave");
    expect(screen.getByTestId("group-chat")).toBeInTheDocument();
    expect(screen.queryByText("Chat list")).not.toBeInTheDocument();
  });

  it.each(["removed", "left"] as const)("deletes a community it is no longer in (%s) in a group's words: nothing to leave", async (status) => {
    const { user, engine } = openGroup(active({ profile: "community", status, canSend: false }));
    engine.on("forgetGroup", () => undefined);
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-forget"));
    expect(screen.queryByTestId("group-leave-dialog")).not.toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete from this device" }));
    expect(engine.callsTo("forgetGroup")).toEqual([{ groupId: "group-1" }]);
  });

  it("opens the members from the header", async () => {
    const { user } = openGroup(active());
    await user.click(screen.getByTestId("group-members"));
    expect(screen.getByTestId("group-members-dialog")).toBeInTheDocument();
  });
});

describe("GroupChat: leaving", () => {
  const leaveFromMenu = async (user: ReturnType<typeof openGroup>["user"]) => {
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId("group-leave"));
    return screen.getByTestId("group-leave-dialog");
  };

  it("says what leaving means before it happens, and can be called off", async () => {
    const { user, engine } = openGroup(active());
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).getByRole("heading")).toHaveTextContent("Leave Friends?");
    expect(dialog).toHaveTextContent("The group and its history go from this device.");
    expect(within(dialog).queryByTestId("group-leave-successor")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("group-leave-dialog")).not.toBeInTheDocument();
    expect(engine.callsTo("leaveGroup")).toEqual([]);
  });

  // A private group takes someone to let the person back in; a community's link lets them in by itself.
  it.each([
    ["mesh", "to come back someone has to let you in again."],
    ["community", "to come back, open the group's link again."],
  ] as const)("says how to come back to a %s group", async (profile, line) => {
    const { user } = openGroup(active({ profile }));
    expect(await leaveFromMenu(user)).toHaveTextContent(line);
  });

  // The last one in: nobody is left to answer the link or let anyone in, so leaving (or Delete) ends the group for good.
  it.each([
    ["mesh", "group-leave"], ["community", "group-leave"], ["mesh", "group-forget"], ["community", "group-forget"],
  ] as const)("tells the last member of a %s group that it ends, not how to come back (%s)", async (profile, item) => {
    const { user } = openGroup(active({ profile, isAdmin: true, members: [member({ key: ME, me: true, online: true, role: "admin" })] }));
    await user.click(screen.getByTestId("group-options"));
    await user.click(screen.getByTestId(item));
    const dialog = screen.getByTestId("group-leave-dialog");
    expect(dialog).toHaveTextContent("You are the only member: the group and its history end here, and nobody can join it again.");
    expect(dialog).not.toHaveTextContent("come back");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeEnabled();
  });

  it("leaves, and goes back to the chat list: the group is gone from it", async () => {
    const { user, engine } = openGroup(active());
    engine.on("leaveGroup", () => ({}));
    const dialog = await leaveFromMenu(user);
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(engine.callsTo("leaveGroup")).toEqual([{ groupId: "group-1" }]);
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
  });

  it("forgets the group's mute with its history: rejoining by link reuses the group id, and it is not muted then", async () => {
    setChatMute(groupChat("group-1"), "forever");
    const { user, engine } = openGroup(active());
    engine.on("leaveGroup", () => ({}));
    const dialog = await leaveFromMenu(user);
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
    expect(mutedUntil(groupChat("group-1"))).toBeUndefined();
  });

  it("forgets what was typed in it and its read mark: a community rejoined by link had the old words in its field", async () => {
    const { user, engine } = openGroup(active());
    engine.on("leaveGroup", () => ({}));
    await user.type(composer(), "the door code is 4471");
    expect(getSessionDraft("group:group-1")).toBe("the door code is 4471");
    markGroupRead("group-1");
    const dialog = await leaveFromMenu(user);
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(await screen.findByText("Chat list")).toBeInTheDocument();
    expect(getSessionDraft("group:group-1")).toBe("");
    expect(groupReadAt("group-1")).toBe(0);
  });

  it("stays, and says why, when the engine refuses", async () => {
    setChatMute(groupChat("group-1"), "forever");
    const { user, engine } = openGroup(active());
    engine.on("leaveGroup", () => { throw new Error("Nobody is online to take over"); });
    const dialog = await leaveFromMenu(user);
    await user.click(within(dialog).getByTestId("group-leave-confirm"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Nobody is online to take over");
    // Still in the group: still muted.
    expect(mutedUntil(groupChat("group-1"))).toBe("forever");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeEnabled();
    expect(screen.getByTestId("group-chat")).toBeInTheDocument();
  });

  const adminOf = (others: GroupMemberView[]) => active({ isAdmin: true, members: [member({ key: ME, me: true, online: true, role: "admin" }), ...others] });

  it("tells the admin who takes over: the first member online", async () => {
    const { user } = openGroup(adminOf([member({ key: BOB, nick: "Bob" }), member({ key: ALICE, nick: "Alice", online: true })]));
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).getByTestId("group-leave-successor")).toHaveTextContent("You are the admin: Alice becomes the admin when you leave.");
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeEnabled();
  });

  // The engine hands the role to the first member in roster order over a direct edge of mine (`successor()`): a member
  // reached through a hub cannot take the role commit, so the dialog does not name one.
  it("names the member the engine hands the role to: the first one over a direct edge, not one reached through a hub", async () => {
    const { user } = openGroup(adminOf([member({ key: BOB, nick: "Bob", online: true, viaHub: true }), member({ key: ALICE, nick: "Alice", online: true })]));
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).getByTestId("group-leave-successor")).toHaveTextContent("You are the admin: Alice becomes the admin when you leave.");
  });

  it("keeps the admin from leaving while the only members online are reached through a hub", async () => {
    const { user } = openGroup(adminOf([member({ key: BOB, nick: "Bob", online: true, viaHub: true })]));
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).queryByTestId("group-leave-successor")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
  });

  it("keeps the admin from leaving while no member is online to take over", async () => {
    const { user } = openGroup(adminOf([member({ key: BOB, nick: "Bob" })]));
    const dialog = await leaveFromMenu(user);
    expect(dialog).toHaveTextContent("Nobody is online to become admin" + "Make someone admin, or wait for a member.");
    expect(within(dialog).queryByTestId("group-leave-successor")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
  });

  it("says in red that a private group's admin must act first", async () => {
    const { user } = openGroup(adminOf([member({ key: BOB, nick: "Bob" })]));
    expect(within(await leaveFromMenu(user)).getByTestId("leave-blocked")).toHaveAttribute("data-tone", "error");
  });

  it("says a community's wait for a hub in the wait tone, not in red", async () => {
    // Nobody at a hub: the button comes back by itself once one is reached, nothing for the person to do meanwhile.
    const { user } = openGroup(active({ profile: "community", isAdmin: true, community: { hub: false, hubs: 1, connected: 0 },
      members: [member({ key: ME, me: true, online: true, role: "admin" }), member({ key: BOB, nick: "Bob" })] }));
    const dialog = await leaveFromMenu(user);
    // Made a member, the admin could still not leave with nobody connected: removing the members is what lets it go.
    expect(dialog).toHaveTextContent("Nobody is online to take your leave" + "Wait for a member to be online, or remove the members first.");
    expect(within(dialog).getByTestId("leave-blocked")).toHaveAttribute("data-tone", "wait");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeDisabled();
  });

  it("lets the admin of a group of one simply leave", async () => {
    const { user } = openGroup(adminOf([]));
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).queryByTestId("group-leave-successor")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("group-leave-confirm")).toBeEnabled();
  });

  it("names an unnamed group", async () => {
    const { user } = openGroup(active({ name: "" }));
    const dialog = await leaveFromMenu(user);
    expect(within(dialog).getByRole("heading", { name: "Leave this group?" })).toBeInTheDocument();
  });
});

describe("GroupChat: history and sending", () => {
  it("names each message's member as the roster knows them now", async () => {
    openGroup(active(), [
      stored({ id: "e1", event: "joined", member: ALICE, text: "someone joined" }),
      stored({ id: "e2", event: "admin", member: ME, text: "admin changed" }),
      stored({ id: "m1", member: ALICE, text: "hi all" }),
      stored({ id: "m2", member: "gone".padEnd(52, "y"), text: "bye" }),
      stored({ id: "m3", sender: "me", member: ME, text: "hello" }),
    ]);
    // Alice is the admin: her name in the line carries the admin's mark.
    expect((await screen.findAllByTestId("group-event"))[0]).toHaveTextContent(/^Alice admin joined$/);
    expect(screen.getByText("You are now the admin")).toBeInTheDocument();
    expect(screen.getByText("~Alice")).toBeInTheDocument();
    // Someone no longer in the roster: named by their key.
    expect(screen.getByText("~Member goneyyyy")).toBeInTheDocument();
    expect(screen.getAllByText(/^~/)).toHaveLength(2);
  });

  it("names an author no longer in the roster by the name the group knew them by", async () => {
    // Removed, then invited again: a new member key, so their earlier messages' key is not in the roster.
    const gone = "gone".padEnd(52, "y");
    openGroup(active({ formerNames: { [gone]: "Carol" } }), [stored({ id: "m1", member: gone, text: "before I left" })]);
    expect(await screen.findByText("~Carol")).toBeInTheDocument();
    expect(screen.queryByText("~Member goneyyyy")).not.toBeInTheDocument();
  });

  it("in a community, names a member who left by the name it was heard under, on their messages and their join line", async () => {
    // Bug hunt r9c: after Caio left, his messages read "~Member xxxx", and his join line, written before his name came,
    // read "Member d19xxqgr joined" right above "Caio is no longer a member".
    const gone = "gone".padEnd(52, "y");
    openGroup(active({ profile: "community", formerNames: { [gone]: "Caio" } }), [
      stored({ id: "e1", event: "joined", member: gone, text: "Member goneyyyy joined" }),
      stored({ id: "m1", member: gone, text: "caio was here" }),
      stored({ id: "e2", event: "gone", member: gone, text: "Caio is no longer a member" }),
    ]);
    expect(await screen.findByText("~Caio")).toBeInTheDocument();
    expect(screen.getAllByTestId("group-event")[0]).toHaveTextContent(/^Caio joined$/);
    expect(screen.queryByText(/Member goneyyyy/)).not.toBeInTheDocument();
  });

  it("keeps what was stored for an event about someone no longer there", async () => {
    openGroup(active(), [stored({ id: "e1", event: "removed", member: "gone".padEnd(52, "y"), text: "Carol was removed" })]);
    expect(await screen.findByText("Carol was removed")).toBeInTheDocument();
  });

  it("follows messages that arrive while it is open", async () => {
    const { engine } = openGroup(active());
    await screen.findByTestId("group-chat");
    act(() => engine.messages("group:group-1", [stored({ id: "m9", member: BOB, text: "late news" })]));
    expect(screen.getByText("late news")).toBeInTheDocument();
    act(() => engine.messages("group:other", [stored({ id: "m10", text: "elsewhere" })]));
    expect(screen.queryByText("elsewhere")).not.toBeInTheDocument();
  });

  it("shows only the open group's history, with what came while it was away", async () => {
    const other = active({ id: "group-2", name: "Others" });
    fakeEngine.update({ groups: [active(), other] });
    const first = [stored({ id: "m1", member: ALICE, text: "in the first group" })];
    // The first group's list comes once; after that, neither group's own list ever does.
    let asked = 0;
    fakeEngine.on("groupMessages", ({ groupId }) => groupId === "group-1" && asked++ === 0 ? first : new Promise<StoredMessage[]>(() => {}));
    function Go() {
      const navigate = useNavigate();
      return <><button onClick={() => navigate("/group/group-1")}>one</button><button onClick={() => navigate("/group/group-2")}>two</button></>;
    }
    renderApp(<><Go /><Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes></>, { route: "/group/group-1" });
    expect(await screen.findByText("in the first group")).toBeInTheDocument();
    await act(async () => screen.getByRole("button", { name: "two" }).click());
    expect(screen.getByTestId("group-name")).toHaveTextContent("Others");
    // Never the last group's messages under this one's name.
    expect(screen.queryByText("in the first group")).not.toBeInTheDocument();
    act(() => fakeEngine.messages("group:group-1", [...first, stored({ id: "m2", member: ALICE, text: "while you were away" })]));
    await act(async () => screen.getByRole("button", { name: "one" }).click());
    expect(screen.getByText("while you were away")).toBeInTheDocument();
  });

  it("a community's lines about a member who has left since read in the app's language", () => {
    const GONE = "gone".padEnd(52, "y");
    fakeEngine.on("groupMessages", () => [
      stored({ id: "e1", event: "joined", member: GONE, text: "Carol joined" }),
      stored({ id: "e2", event: "admin", member: GONE, text: "Carol is now the admin", timestamp: 1_700_000_000_001 }),
      stored({ id: "e3", event: "renamed", member: GONE, text: "Carol renamed the group to “Town”", timestamp: 1_700_000_000_002 }),
      stored({ id: "e4", event: "picture", member: GONE, text: "Carol changed the group's picture", timestamp: 1_700_000_000_003 }),
      stored({ id: "e5", event: "picture", member: GONE, text: "Carol removed the group's picture", timestamp: 1_700_000_000_004 }),
    ]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [active({ profile: "community" })] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    return screen.findAllByTestId("group-event").then(lines => expect(lines.map(l => l.textContent)).toEqual([
      "Carol entrou", "Carol agora administra o grupo", "Carol renomeou o grupo para “Town”", "Carol alterou a foto do grupo", "Carol removeu a foto do grupo",
    ]));
  });

  it.each([
    ["ja", "グループを作成しました。グループの全員が", "参加しました。グループの全員が"],
    ["zh", "群组已创建。", "你已加入。"],
    ["pt", "Grupo criado. ", "Você entrou. "],
  ] as const)("in %s, the first line joins its sentence and the read note as the language does", async (language, created, joined) => {
    // Bug hunt 1102-groups-ux: "参加しました。 グループの全員が…", a Latin space after 。 in Japanese and Chinese.
    fakeEngine.on("groupMessages", () => [
      stored({ id: "e1", event: "created", text: "Group created. Everyone in the group can read…" }),
      stored({ id: "e2", event: "joined", text: "You joined. Everyone in the group can read…", timestamp: 1_700_000_000_001 }),
    ]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [active()] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language });
    const [first, second] = (await screen.findAllByTestId("group-event")).map(l => l.textContent ?? "");
    expect(first.startsWith(created)).toBe(true);
    expect(second.startsWith(joined)).toBe(true);
    if (language !== "pt") expect(`${first}${second}`).not.toMatch(/。 /);
  });

  for (const profile of ["mesh", "community"] as const) it(`after being removed (${profile}), my own lines still read as mine, in the app's language`, async () => {
    // Bug hunt 1008-1246: once removed the roster no longer has me, so "You are now the admin" read "Membro meyyyyyy agora é o admin".
    fakeEngine.on("groupMessages", () => [
      stored({ id: "e1", event: "admin", member: ME, text: "You are now the admin" }),
      stored({ id: "e2", event: "renamed", member: ME, text: "You renamed the group to “Ghost Club”", timestamp: 1_700_000_000_001 }),
      stored({ id: "e3", event: "picture", member: ME, text: "You changed the group's picture", timestamp: 1_700_000_000_002 }),
      stored({ id: "e4", event: "picture", member: ME, text: "You removed the group's picture", timestamp: 1_700_000_000_003 }),
      stored({ id: "e5", event: "removed", text: "You were removed from this group", timestamp: 1_700_000_000_004 }),
    ]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [active({ profile, status: "removed", myKey: ME, members: members.filter(m => !m.me) })] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    const lines = await screen.findAllByTestId("group-event");
    expect(lines.map(l => l.textContent)).toEqual([
      "Agora você administra o grupo", "Você renomeou o grupo para “Ghost Club”", "Você alterou a foto do grupo", "Você removeu a foto do grupo", "Removeram você deste grupo",
    ]);
  });

  it("says a fork or a removal with the core's own reason in the app's language", () => {
    fakeEngine.on("groupMessages", () => [
      stored({ id: "e1", event: "forked", text: "Member 3r69cgd5 holds a different membership history for epoch 4. Membership changes are halted; the admin must re-form the group." }),
      stored({ id: "e2", event: "forked", text: "The admin signed two different changes after epoch 5. Membership changes are halted; the admin must re-form the group.", timestamp: 1_700_000_000_001 }),
      stored({ id: "e3", event: "removed", text: "Removed by a reason this app does not know", timestamp: 1_700_000_000_002 }),
    ]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [active()] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    return screen.findAllByTestId("group-event").then(lines => expect(lines.map(l => l.textContent)).toEqual([
      "O histórico de membros se bifurcou", "O histórico de membros se bifurcou", "Removeram você deste grupo",
    ]));
  });

  it("sends what is typed to the group", async () => {
    const { user, engine } = openGroup(active());
    engine.on("sendGroupMessage", () => ({ error: null }));
    await user.type(composer(), "dinner at eight{Enter}");
    expect(engine.callsTo("sendGroupMessage")).toEqual([{ groupId: "group-1", text: "dinner at eight" }]);
    expect(composer()).toHaveValue("");
  });

  it("keeps the draft when the engine refuses it", async () => {
    const { user, engine } = openGroup(active());
    engine.on("sendGroupMessage", () => ({ error: "You are no longer in this group" }));
    await user.type(composer(), "anyone?{Enter}");
    expect(await screen.findByText("You are no longer in this group")).toBeInTheDocument();
    expect(composer()).toHaveValue("anyone?");
  });

  it("says why the engine refused it in the app's language", async () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined)
      .on("sendGroupMessage", () => ({ error: "This epoch's key has not arrived yet. Wait for a member to catch you up." }));
    fakeEngine.update({ groups: [active()] });
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    await user.type(composer(), "alguém?{Enter}");
    expect(await screen.findByText("A chave mais recente do grupo não chegou. Um membro vai te atualizar.")).toBeInTheDocument();
    expect(composer()).toHaveValue("alguém?");
  });
});

describe("GroupChat: the mark on a message of mine", () => {
  it("marks a message of mine sent, never delivered: a group has no receipts", async () => {
    const { user } = openGroup(active(), [stored({ id: "m3", sender: "me", member: ME, text: "hello" })]);
    const mark = await screen.findByTestId("message-delivery");
    expect(mark).toHaveAttribute("data-delivery", "unacked");
    expect(mark).toHaveAccessibleName("Sent");
    await user.click(mark);
    expect(screen.getByTestId("message-delivery-tip")).toHaveTextContent("Sent to the group. Groups have no receipts.");
  });

  it("marks a text I wrote after I had been removed not sent, says why, and offers nothing to send it again", async () => {
    const { user } = openGroup(active(), [stored({ id: "m3", sender: "me", member: ME, text: "anyone?", delivery: "failed", deliveryError: NotSent.REMOVED })]);
    const mark = await screen.findByTestId("message-delivery");
    expect(mark).toHaveAttribute("data-delivery", "failed");
    expect(mark).toHaveAccessibleName("Not sent");
    expect(mark.tagName).not.toBe("BUTTON");
    await user.click(mark);
    expect(screen.getByTestId("message-delivery-tip")).toHaveTextContent("Not sent: you had been removed from the group. Nobody got it.");
    expect(screen.queryByRole("button", { name: /send again/i })).toBeNull();
  });
});

describe("GroupChat: the read mark", () => {
  // Every write is a `storage` event in each other page of the app, and their chat lists redraw for it.
  it("is written once on opening, not again for engine states where nothing new came", () => {
    const at = 1_700_000_000_000;
    const { engine } = openGroup(active({ lastMessageAt: at }));
    const before = groupReadAt("group-1");
    expect(before).toBeGreaterThanOrEqual(at);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    for (let i = 0; i < 20; i++) {
      act(() => engine.update({ groups: [active({ lastMessageAt: at, members: [members[0], { ...members[1], online: i % 2 === 0 }, members[2]] })] }));
    }
    expect(setItem.mock.calls.filter(([key]) => key.includes("group_read_"))).toEqual([]);
    expect(groupReadAt("group-1")).toBe(before);
  });

  it("is written again when a new message comes, and once more when a hidden page shows what came meanwhile", () => {
    let hidden = false;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
    const at = Date.now() + 60_000; // a member's clock ahead of this one
    const { engine } = openGroup(active({ lastMessageAt: at }));
    expect(groupReadAt("group-1")).toBe(at);
    act(() => engine.update({ groups: [active({ lastMessageAt: at + 1 })] }));
    expect(groupReadAt("group-1")).toBe(at + 1);
    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    act(() => engine.update({ groups: [active({ lastMessageAt: at + 2 })] }));
    expect(groupReadAt("group-1")).toBe(at + 1);
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(groupReadAt("group-1")).toBe(at + 2);
  });

  // After a restart a message written before the mark but handed over later has lastMessageAt at its writing time,
  // lastPeerMessageAt (and lastMentionAt) at its arrival: the list calls it unread, so opening reads it.
  it("reads a member's message that came after the mark though it was written before", () => {
    const read = Date.now() + 60_000;
    markGroupRead("group-1", read);
    const late = active({ lastMessageAt: read, lastPeerMessageAt: read + 53_000 });
    const { engine } = openGroup(late);
    expect(groupReadAt("group-1")).toBe(read + 53_000);
    act(() => engine.update({ groups: [{ ...late, lastMentionAt: read + 54_000 }] }));
    expect(groupReadAt("group-1")).toBe(read + 54_000);
  });
});
