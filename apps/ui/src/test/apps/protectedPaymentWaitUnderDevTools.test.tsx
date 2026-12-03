// covers: apps.pls-escrow-studio
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

await loadStudioLocale("en");

const ME = toZ32(new Uint8Array(32).fill(61));
const CER = toZ32(new Uint8Array(32).fill(62));
const OMA = toZ32(new Uint8Array(32).fill(63));

function group(joined: [string, string, string][], invited: string[]) {
  return {
    id: "grp-wait-1",
    name: "Icon pack",
    profile: "mesh",
    status: "active",
    canSend: true,
    isAdmin: true,
    createdAt: 1,
    lastMessageAt: 1,
    invited,
    memberLinks: Object.fromEntries(joined.map(([linkId, key]) => [linkId, key])),
    members: [
      { key: ME, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
      ...joined.map(([, key, nick]) => ({ key, role: "member", me: false, nick, online: true, missing: 0 })),
    ],
  } as never;
}

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** A 1:1 chat's Protected Payment with a contact as mediator: a new group, waiting for both, then Developer tools. */
async function waitingUnderDevTools() {
  const propose = vi.fn(async () => ({ escrow: { id: "esc-1" }, messageId: "m-1", cardMessageId: "c-1" }));
  fakeEngine.on("createGroup", async () => ({ groupId: "grp-wait-1" }));
  fakeEngine.on("inviteToGroup", async () => undefined);
  fakeEngine.on("escrowPropose", propose as never);
  fakeEngine.setState({
    settings: { nick: "Ana" } as never,
    links: [
      { id: "link-cerebro", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(64)), label: "Cerebro", profile: "paired-chat/1", dataLink: "open" } as never,
      { id: "link-omarchy", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(65)), label: "Omarchy", profile: "paired-chat/1", dataLink: "open" } as never,
    ],
    groups: [],
  });
  const onClose = vi.fn();
  const view = renderApp(
    <>
      <PlsEscrowStudio chat={{ linkId: "link-cerebro", contactName: "Cerebro" }} onClose={onClose} />
      <Where />
    </>,
    { route: "/chat/link-cerebro" },
  );
  fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Icon pack" } });
  await view.user.click(screen.getByTestId("pls-protected-submit"));
  await waitFor(() => expect(screen.getByTestId("pls-protected-waiting")).toHaveTextContent(/Cerebro.*Omarchy/));
  act(() => fakeEngine.update({ groups: [group([], ["link-cerebro", "link-omarchy"])] }));

  await view.user.click(screen.getByTestId("pls-studio-dev-toggle"));
  expect(screen.getByTestId("pls-escrow-studio")).toHaveAttribute("data-studio-mode", "advanced");
  // Work in the Builder, which closing the Studio would throw away
  fireEvent.change(screen.getByTestId("pls-input-title"), { target: { value: "My own draft" } });
  return { ...view, onClose, propose };
}

describe("Protected Payment waiting for its invitees while Developer tools show", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends when they join but keeps the Studio open, says so there, and leaves for the group back in Simple view", async () => {
    const { user, onClose, propose } = await waitingUnderDevTools();
    // The wait itself is said in Developer tools, not only in the hidden form
    expect(within(screen.getByTestId("pls-studio-payment-notices")).getByTestId("pls-protected-waiting")).toBeVisible();

    act(() =>
      fakeEngine.update({ groups: [group([["link-cerebro", CER, "Cerebro"], ["link-omarchy", OMA, "Omarchy"]], [])] }),
    );
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1));
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ linkId: "group:grp-wait-1", sellerPeer: CER, arbitratorPeer: OMA }));

    const sent = await screen.findByTestId("pls-protected-sent");
    expect(sent).toBeVisible();
    expect(sent).toHaveTextContent(/^The request was sent in \u2068Icon pack\u2069\.$/);
    expect(sent.closest('[role="status"]')).toHaveAttribute("aria-live", "polite");
    expect(screen.getByTestId("pls-protected-sent-open")).toHaveTextContent("Open group");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("where")).toHaveTextContent("/chat/link-cerebro");
    expect(screen.getByTestId("pls-escrow-studio")).toHaveAttribute("data-studio-mode", "advanced");
    expect(screen.getByTestId("pls-input-title")).toHaveValue("My own draft");

    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("where")).toHaveTextContent("/group/grp-wait-1");
    // Once: Developer tools and back again do not leave a second time
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(propose).toHaveBeenCalledTimes(1);
  });

  it("opens the group from the notice, once", async () => {
    const { user, onClose } = await waitingUnderDevTools();
    act(() =>
      fakeEngine.update({ groups: [group([["link-cerebro", CER, "Cerebro"], ["link-omarchy", OMA, "Omarchy"]], [])] }),
    );
    await user.click(await screen.findByTestId("pls-protected-sent-open"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("where")).toHaveTextContent("/group/grp-wait-1");
    expect(screen.queryByTestId("pls-protected-sent")).toBeNull();
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows an invitee's no in Developer tools, as an alert outside the hidden form", async () => {
    const { user, onClose, propose } = await waitingUnderDevTools();
    act(() => fakeEngine.update({ groups: [group([["link-cerebro", CER, "Cerebro"]], [])] }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-testid", "pls-protected-error");
    expect(alert).toHaveTextContent(/Omarchy.*not joining/);
    expect(alert).toBeVisible();
    expect(screen.getByTestId("pls-studio-payment-notices")).toContainElement(alert);
    expect(screen.queryByTestId("pls-protected-waiting")).toBeNull();
    expect(propose).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Back in Simple view it is in the form, as before
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByTestId("pls-protected-payment")).toContainElement(screen.getByTestId("pls-protected-error"));
    expect(screen.getByTestId("pls-protected-error")).toBeVisible();
    expect(screen.getByTestId("pls-protected-submit")).toBeEnabled();
  });
});
