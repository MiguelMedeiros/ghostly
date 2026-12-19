import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

await loadStudioLocale("en");

describe("Protected Payment from a 1:1 chat, edited while its new group is being made", () => {
  const bobMember = toZ32(new Uint8Array(32).fill(55));
  const group = {
    id: "grp-edit-1",
    name: "Logo files",
    profile: "mesh",
    status: "active",
    canSend: true,
    isAdmin: true,
    createdAt: 1,
    lastMessageAt: 1,
    invited: [],
    memberLinks: { "link-bob": bobMember },
    members: [
      { key: toZ32(new Uint8Array(32).fill(56)), role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
      { key: bobMember, role: "member", nick: "Bob", online: true, missing: 0 },
    ],
  } as never;

  function render(made: Promise<{ groupId: string }>) {
    const createGroup = vi.fn(() => made);
    const inviteToGroup = vi.fn(async () => {});
    const escrowPropose = vi.fn(async () => ({ escrow: { id: "esc-edit-1" }, messageId: "m-e1", cardMessageId: "c-e1" }));
    fakeEngine.on("createGroup", createGroup as never);
    fakeEngine.on("enableGroupLink", vi.fn(async () => {}) as never);
    fakeEngine.on("inviteToGroup", inviteToGroup as never);
    fakeEngine.on("escrowPropose", escrowPropose as never);
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [{ id: "link-bob", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(54)), label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never],
      groups: [],
    });
    const onClose = vi.fn();
    const rendered = renderApp(<PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={onClose} />, {
      route: "/chat/link-bob",
    });
    return { createGroup, inviteToGroup, escrowPropose, onClose, ...rendered };
  }

  it("sends nothing the form no longer says, and the next press sends what it says into the group already made", async () => {
    let made!: (value: { groupId: string }) => void;
    const { createGroup, escrowPropose, onClose, user } = render(new Promise((resolve) => (made = resolve)));
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo files" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(createGroup).toHaveBeenCalledTimes(1));

    // The amount and the description change while the group is still being made, then Bob joins it
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "5000" } });
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo files, draft only" } });
    await act(async () => made({ groupId: "grp-edit-1" }));
    act(() => fakeEngine.update({ groups: [group] }));
    await act(async () => {});
    expect(escrowPropose).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pls-protected-waiting")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("pls-protected-submit")).toBeEnabled());

    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(escrowPropose).toHaveBeenCalledTimes(1));
    expect(escrowPropose).toHaveBeenCalledWith(
      expect.objectContaining({
        linkId: "group:grp-edit-1",
        amountSats: 5000,
        title: "Logo files, draft only",
        sellerPeer: bobMember,
      }),
    );
    expect(createGroup).toHaveBeenCalledTimes(1);
  });

  it("an edit while the invitation goes out sends nothing old either", async () => {
    let invited!: () => void;
    const { escrowPropose, inviteToGroup, user } = render(Promise.resolve({ groupId: "grp-edit-1" }));
    inviteToGroup.mockImplementation(() => new Promise<void>((resolve) => (invited = resolve)));
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo files" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(inviteToGroup).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "5000" } });
    await act(async () => invited());
    act(() => fakeEngine.update({ groups: [group] }));
    await act(async () => {});
    expect(escrowPropose).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.getByTestId("pls-protected-submit")).toBeEnabled());
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(escrowPropose).toHaveBeenCalledTimes(1));
    expect(escrowPropose).toHaveBeenCalledWith(expect.objectContaining({ linkId: "group:grp-edit-1", amountSats: 5000 }));
  });
});
