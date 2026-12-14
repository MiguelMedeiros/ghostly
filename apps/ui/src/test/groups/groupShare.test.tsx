import { act, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMUNITY_LIMITS, MAX_GROUP_MEMBERS, createIdentity, encodeGroupEntryLink } from "@ghostly/core";
import type { GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { GroupShareDialog } from "../../components/GroupLinkPanel";
import { LeaveGroupDialog } from "../../components/LeaveGroupDialog";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.link.enable, groups.create

// A link decodes only with a real group id (22 characters) and a real entry key.
const ID = "AbCdEfGhIjKlMnOpQrStUv";
const LINK = encodeGroupEntryLink({ g: ID, host: createIdentity().pubKeyZ32 });
const URL_OF = `${window.location.origin}/#/join/${LINK}`;
const ME = "me".padEnd(52, "y");
const me: GroupMemberView = { key: ME, role: "admin", me: true, online: true, missing: 0 };
const admin = (patch: Partial<GroupView> = {}) => groupView({ id: ID, status: "active", epoch: 1, isAdmin: true, members: [me], ...patch });

function openGroup(group: GroupView, state?: unknown) {
  fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
  fakeEngine.update({ groups: [group] });
  return renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: state ? { pathname: `/group/${ID}`, state } : `/group/${ID}` });
}

describe("the group header's Share link", () => {
  it("is there for the admin of an active group only", () => {
    openGroup(admin({ isAdmin: false }));
    expect(screen.queryByTestId("group-share")).not.toBeInTheDocument();
  });

  it("opens the link, big, with Share and Copy", async () => {
    const { user } = openGroup(admin({ entryLink: LINK }));
    await user.click(screen.getByTestId("group-share"));
    const dialog = screen.getByTestId("group-share-dialog");
    expect(dialog).toHaveTextContent("Share Friends");
    expect(screen.getByRole("textbox", { name: "Group link" })).toHaveValue(URL_OF);
    expect(screen.getByTestId("group-link-note")).toHaveTextContent("Anyone who opens this link joins");
    // The big panel shows its QR at once.
    expect(screen.getByTestId("group-link-qr")).toBeInTheDocument();
    await user.click(screen.getByTestId("group-share-done"));
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
  });

  // A phone on its side (844 × 390) is 768 px wide: it reached past the status bar and the home bar, and its link
  // buttons were 24 px tall there, the phone's 44 px being for under 768 px only.
  it("keeps the dialog inside the screen's safe area, with a thumb's height for its buttons on any touch screen", async () => {
    const { user } = openGroup(admin({ entryLink: LINK }));
    await user.click(screen.getByTestId("group-share"));
    expect(screen.getByTestId("group-share-dialog")).toHaveClass(
      "w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))]",
      "max-h-[min(92dvh,calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom))))]",
    );
    for (const id of ["group-link-reset", "group-link-disable"]) expect(screen.getByTestId(id)).toHaveClass("touch:min-h-11", "touch:px-3");
  });

  it("turns a link that is off on first", async () => {
    const { user, engine } = openGroup(admin());
    engine.on("enableGroupLink", () => {
      // The engine answers with the link, and the state that follows carries it.
      queueMicrotask(() => engine.update({ groups: [admin({ entryLink: LINK })] }));
      return { link: LINK };
    });
    await user.click(screen.getByTestId("group-share"));
    expect(engine.callsTo("enableGroupLink")).toEqual([{ groupId: ID }]);
    expect(await screen.findByTestId("group-share-dialog")).toBeInTheDocument();
  });

  it("stays open when the link is turned off in it, saying so; turned on again from the members, it does not come back by itself", async () => {
    const { user, engine } = openGroup(admin({ entryLink: LINK }));
    engine.on("enableGroupLink", () => { queueMicrotask(() => engine.update({ groups: [admin({ entryLink: LINK })] })); return { link: LINK }; })
      .on("disableGroupLink", () => { queueMicrotask(() => engine.update({ groups: [admin()] })); });
    await user.click(screen.getByTestId("group-share"));
    const dialog = await screen.findByTestId("group-share-dialog");
    await user.click(within(dialog).getByTestId("group-link-disable"));
    await user.click(screen.getByTestId("group-link-ask-confirm"));
    expect(await screen.findByTestId("group-link-enable")).toBeInTheDocument();
    expect(screen.getByTestId("group-share-dialog")).toHaveTextContent("The link is off");
    await user.click(screen.getByTestId("group-share-done"));
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    // The members panel turns it on again: the link shows there, and nothing opens over it.
    await user.click(screen.getByTestId("group-members"));
    await user.click(within(screen.getByTestId("group-members-dialog")).getByTestId("group-link-enable"));
    expect(await within(screen.getByTestId("group-members-dialog")).findByTestId("group-link-url")).toHaveValue(URL_OF);
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
  });

  it("says so when the link cannot be turned on", async () => {
    const { user, engine } = openGroup(admin());
    engine.on("enableGroupLink", () => { throw new Error("The group is full"); });
    await user.click(screen.getByTestId("group-share"));
    expect(await screen.findByTestId("group-notice")).toHaveTextContent("The group is full");
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
  });
});

describe("the group header on a phone", () => {
  /** How wide the window is, as matchMedia reads it. */
  const viewport = (width: number, height = 640) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); viewport(1024, 768); });

  it.each([320, 375, 390, 480])("at %d px has Share link as a row of ⋮, which opens the link and gives focus back to ⋮", async (width) => {
    viewport(width);
    const { user } = openGroup(admin({ entryLink: LINK }));
    expect(screen.queryByTestId("group-share")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("group-options"));
    await user.click(within(screen.getByTestId("group-options-menu")).getByTestId("group-share"));
    expect(await screen.findByTestId("group-share-dialog")).toHaveTextContent("Share Friends");
    act(() => { screen.getByTestId("group-share-dialog").dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-options")).toHaveFocus();
  });

  it("keeps Share link in the header wider than a phone, and not in ⋮", async () => {
    viewport(481);
    const { user } = openGroup(admin({ entryLink: LINK }));
    expect(screen.getByTestId("group-share")).toBeInTheDocument();
    await user.click(screen.getByTestId("group-options"));
    expect(within(screen.getByTestId("group-options-menu")).queryByTestId("group-share")).not.toBeInTheDocument();
  });

  it("moves Share link into ⋮ in a narrow column on a touch screen, and keeps it in the row with a mouse", () => {
    const matchMedia = window.matchMedia.bind(window);
    const pointer = (touch: boolean) => vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query === "(any-pointer: coarse)" || query === "(any-pointer: fine)"
        ? ({ ...matchMedia(query), matches: query === "(any-pointer: coarse)" ? touch : !touch } as MediaQueryList)
        : matchMedia(query));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "group-chat" ? 330 : 0;
    });
    pointer(true);
    viewport(844, 390);
    const { unmount } = openGroup(admin({ entryLink: LINK }));
    expect(screen.queryByTestId("group-share")).not.toBeInTheDocument();
    unmount();

    pointer(false);
    viewport(900, 700);
    openGroup(admin({ entryLink: LINK }));
    expect(screen.getByTestId("group-share")).toBeInTheDocument();
  });

  // A 1:1 chat's header with a mouse takes the phone's in a column of 20 rem or less (usePhoneHeader's `mouse`); a
  // group's keeps the column for a touch screen only, and its Share link in the row.
  it("keeps Share link in the row with a mouse at a 24 px browser font in a 400 px column", () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query === "(any-pointer: coarse)" || query === "(any-pointer: fine)" ? ({ ...matchMedia(query), matches: query === "(any-pointer: fine)" } as MediaQueryList) : matchMedia(query));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "group-chat" ? 400 : 0;
    });
    document.documentElement.style.fontSize = "24px";
    try {
      viewport(820, 800);
      openGroup(admin({ entryLink: LINK }));
      expect(screen.getByTestId("group-share")).toBeInTheDocument();
    } finally {
      document.documentElement.style.fontSize = "";
    }
  });
});

// In a narrow mouse pane (a Desktop window at 900x700 leaves a 479 px column beside the list), Share stays in the row
// (`!phoneHeader`) and hides its label by the header's width rather than the window's.
describe("the group header's Share link in a narrow pane", () => {
  it("hides its label by the header's width, not the window's", () => {
    openGroup(admin({ entryLink: LINK }));
    const share = screen.getByTestId("group-share");
    const label = within(share).getByText("Share link");
    expect(label).toHaveClass("@max-[480px]/group-head:hidden");
    expect(label).not.toHaveClass("max-[480px]:hidden");
    expect(share.closest(".\\@container\\/group-head")).toContainElement(screen.getByTestId("group-name"));
  });
});

describe("a link that lets nobody in", () => {
  it("tells the admin, and New link asks first, replaces it and shows the new one to share", async () => {
    const NEW = encodeGroupEntryLink({ g: ID, host: createIdentity().pubKeyZ32 });
    const { user, engine } = openGroup(admin({ entryLink: LINK, entryJammed: true }));
    engine.on("enableGroupLink", () => { queueMicrotask(() => engine.update({ groups: [admin({ entryLink: NEW })] })); return { link: NEW }; });
    expect(screen.getByTestId("group-link-jammed")).toHaveTextContent("Nobody can join with this group's link right now");
    expect(screen.getByTestId("group-link-jammed-reset")).toHaveClass("touch:min-h-11", "touch:px-3");
    await user.click(screen.getByTestId("group-link-jammed-reset"));
    expect(screen.getByTestId("group-link-ask-dialog")).toHaveAttribute("data-kind", "reset");
    expect(engine.callsTo("enableGroupLink")).toEqual([]);
    await user.click(screen.getByTestId("group-link-ask-confirm"));
    expect(engine.callsTo("enableGroupLink")).toEqual([{ groupId: ID, reset: true }]);
    expect(await screen.findByTestId("group-share-dialog")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Group link" })).toHaveValue(`${window.location.origin}/#/join/${NEW}`);
    expect(screen.queryByTestId("group-link-jammed")).not.toBeInTheDocument();
  });

  it("is not shown to a member who is not the admin, nor while the link works", () => {
    const { unmount } = openGroup(admin({ entryLink: LINK, entryJammed: true, isAdmin: false }));
    expect(screen.queryByTestId("group-link-jammed")).not.toBeInTheDocument();
    unmount();
    openGroup(admin({ entryLink: LINK }));
    expect(screen.getByTestId("group-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("group-link-jammed")).not.toBeInTheDocument();
  });
});

describe("a group's long one-word name", () => {
  const name = "Donaudampfschifffahrtsgesellschaftskapitaenswitwenrentenkassen";

  it("breaks onto the next line in the title of the share dialog", () => {
    renderApp(<GroupShareDialog group={admin({ name, entryLink: LINK })} created onClose={() => {}} />);
    expect(screen.getByRole("heading", { name: `${name} is ready` }).className).toContain("break-words");
  });

  it.each([false, true])("breaks onto the next line in the title of the leave dialog (forget: %s)", (forget) => {
    renderApp(<LeaveGroupDialog group={admin({ name })} forget={forget} onClose={() => {}} onConfirm={async () => {}} />);
    expect(within(screen.getByTestId("group-leave-dialog")).getByRole("heading").className).toContain("break-words");
  });
});

describe("GroupShareDialog", () => {
  it("is where a new group ends: ready, and on to the group", async () => {
    const onClose = vi.fn();
    const { user } = renderApp(<GroupShareDialog group={admin({ entryLink: LINK })} created onClose={onClose} />);
    expect(screen.getByRole("heading", { name: "Friends is ready" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to the group" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("copies the link when this browser has no way to share it", async () => {
    // happy-dom has no Web Share API and the web app no share sheet: Share falls back to a copy, and says so.
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { user } = renderApp(<GroupShareDialog group={admin({ entryLink: LINK })} onClose={() => {}} />);
    await user.click(screen.getByTestId("group-link-share"));
    expect(writeText).toHaveBeenCalledWith(URL_OF);
    expect(screen.getByTestId("group-link-copy")).toHaveTextContent("Copied");
  });

  it("says Shared when the browser shared it", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    try {
      const { user } = renderApp(<GroupShareDialog group={admin({ name: "", entryLink: LINK })} onClose={() => {}} />);
      await user.click(screen.getByTestId("group-link-share"));
      expect(share).toHaveBeenCalledWith({ title: "Join a group on Ghostly", url: URL_OF });
      expect(screen.getByTestId("group-link-share")).toHaveTextContent("Shared");
    } finally {
      delete (navigator as { share?: unknown }).share;
    }
  });

  it("gives the focus back to Share when the link it opened closes", async () => {
    const { user } = openGroup(admin({ entryLink: LINK }));
    const share = screen.getByTestId("group-share");
    await user.click(share);
    expect(screen.getByTestId("group-share-dialog")).toContainElement(document.activeElement as HTMLElement);
    act(() => { screen.getByTestId("group-share-dialog").dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(share);
  });

  it("keeps a community member's focus in the dialog when the admin turns the link off under it, then gives it to the ⋮, Share gone", async () => {
    const member = admin({ isAdmin: false, profile: "community", entryLink: LINK, members: [{ ...me, role: "member" }] });
    const { user } = openGroup(member);
    await user.click(screen.getByTestId("group-share"));
    const dialog = screen.getByTestId("group-share-dialog");
    expect(within(dialog).getByTestId("group-link-share")).toHaveFocus();
    act(() => fakeEngine.update({ groups: [{ ...member, entryLink: undefined }] }));
    expect(within(dialog).getByTestId("group-link")).toHaveAttribute("data-state", "off");
    expect(screen.queryByTestId("group-share")).not.toBeInTheDocument();
    // Both fell to the page: Share went with the panel's swap, and the header's Share Done would give it back to.
    expect(screen.getByTestId("group-share-done")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-options")).toHaveFocus();
  });

  it("no longer says that whoever opens the link joins once the link is off, for the admin, a new group or a community member", async () => {
    const member = admin({ isAdmin: false, profile: "community", entryLink: LINK, members: [{ ...me, role: "member" }] });
    for (const [group, created] of [[admin({ entryLink: LINK }), false], [admin({ entryLink: LINK }), true], [member, false]] as const) {
      const { user, unmount } = openGroup(group, created ? { share: "created" } : undefined);
      if (!created) await user.click(screen.getByTestId("group-share"));
      const dialog = await screen.findByTestId("group-share-dialog");
      expect(dialog).toHaveTextContent(created ? "Share its link to bring people in" : "Whoever opens this link joins the group.");
      act(() => fakeEngine.update({ groups: [{ ...group, entryLink: undefined }] }));
      expect(within(dialog).getByTestId("group-link")).toHaveAttribute("data-state", "off");
      expect(dialog).toHaveTextContent(group.isAdmin ? "The link is off" : "turned the link off");
      expect(dialog).not.toHaveTextContent("Whoever opens this link joins the group.");
      expect(dialog).not.toHaveTextContent("Share its link to bring people in");
      unmount();
    }
  });

  it("does not say that whoever opens the link joins while the group is full, for the admin, a new group or a community member; one short of full, it does", async () => {
    const others = (n: number) => Array.from({ length: n }, (_, i): GroupMemberView => ({ ...me, key: String(i).padEnd(52, "z"), role: "member", me: false }));
    const owner = (n: number) => admin({ entryLink: LINK, members: [me, ...others(n - 1)] });
    const member = (n: number) => admin({ isAdmin: false, profile: "community", entryLink: LINK, members: [{ ...me, role: "member" }, ...others(n - 1)] });
    for (const [group, cap, created] of [[owner, MAX_GROUP_MEMBERS, false], [owner, MAX_GROUP_MEMBERS, true], [member, COMMUNITY_LIMITS.members, false]] as const) {
      for (const count of [cap - 1, cap]) {
        const { user, unmount } = openGroup(group(count), created ? { share: "created" } : undefined);
        if (!created) await user.click(screen.getByTestId("group-share"));
        const dialog = await screen.findByTestId("group-share-dialog");
        const hint = created ? "Share its link to bring people in" : "Whoever opens this link joins the group.";
        if (count < cap) expect(dialog).toHaveTextContent(hint);
        else {
          expect(within(dialog).getByTestId("group-link-note")).toHaveTextContent(`The group is full (${cap} of ${cap}). Nobody joins until someone leaves.`);
          expect(dialog).not.toHaveTextContent(hint);
        }
        unmount();
      }
    }
  });

  it("closes when a community member is removed under it, rather than say the admin turned the link off, and gives the focus to the line that says why", async () => {
    const member = admin({ isAdmin: false, profile: "community", entryLink: LINK, members: [{ ...me, role: "member" }] });
    const { user } = openGroup(member);
    await user.click(screen.getByTestId("group-share"));
    expect(screen.getByTestId("group-share-dialog")).toContainElement(document.activeElement as HTMLElement);
    // Out of the group, the engine has no link for me any more: the link is still on for everyone else.
    act(() => fakeEngine.update({ groups: [{ ...member, status: "removed", entryLink: undefined, canSend: false }] }));
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-notice")).toHaveTextContent("You were removed. Open the group's link to join again.");
    expect(screen.getByTestId("group-notice")).toHaveFocus();
  });

  it("leaves the focus in the group when a new group's link is put away: on what had it, else on Share", async () => {
    const { user } = openGroup(admin({ entryLink: LINK }), { share: "created" });
    await user.click(await screen.findByRole("button", { name: "Go to the group" }));
    expect(screen.queryByTestId("group-share-dialog")).not.toBeInTheDocument();
    expect([screen.getByPlaceholderText("Message…"), screen.getByTestId("group-share")]).toContain(document.activeElement);
  });

  it("hands out the public web app's address from the desktop app and Android, served over http from an address no other device opens", () => {
    // Windows and Android serve the app from http://tauri.localhost: an http page, but not one a link may name.
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    try {
      renderApp(<GroupShareDialog group={admin({ entryLink: LINK })} onClose={() => {}} />);
      expect(screen.getByRole("textbox", { name: "Group link" })).toHaveValue(`https://app.ghostly.tools/#/join/${LINK}`);
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    renderApp(<GroupShareDialog group={admin({ entryLink: LINK })} onClose={onClose} />);
    act(() => { screen.getByTestId("group-share-dialog").dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
