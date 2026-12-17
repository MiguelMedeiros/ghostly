import { act, configure, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeviceInvite } from "@ghostly/core";
import { AddDeviceDialog } from "../../components/devices/AddDeviceDialog";
import { JoinProfileDialog } from "../../components/devices/JoinProfileDialog";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { hashPassword } from "../../lib/settings";
import { renderApp } from "../render";

// covers: calls.audio

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const waiting = { role: "inviter" as const, step: "waiting" as const, code: "ghostly1zexample", expires: Math.floor(Date.now() / 1000) + 600 };

/** Settings with Add a device open, and a chat that may ring. */
function Host({ ringing }: { ringing: boolean }) {
  const [open, setOpen] = useState(true);
  return <>
    {open && <AddDeviceDialog onClose={() => setOpen(false)} />}
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />}
  </>;
}

/**
 * A ring is no Close: the card opens as a modal layer of its own over Add a device, and the code on screen and the
 * enrollment behind it stay. Once the ringing stops, the focus goes back into the dialog.
 */
describe("a call that rings while a device is being added", () => {
  it("leaves the code and the enrollment running, and the focus goes back into the dialog after", async () => {
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
    const view = renderApp(<Host ringing={false} />);
    view.engine.on("deviceEnrollInvite", () => waiting);
    view.engine.on("deviceHandoffVerifier", () => undefined);
    view.engine.on("deviceEnrollCancel", () => undefined);
    view.engine.on("deviceEnrollView", () => waiting);
    await view.user.type(screen.getByTestId("device-add-password"), "a long password");
    await view.user.click(screen.getByTestId("device-add-next"));
    await screen.findByTestId("device-add-code");
    const before = document.activeElement;

    await act(async () => view.rerender(<Host ringing />));
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });

    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus());
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-add-code")).not.toBeNull();

    await act(async () => view.rerender(<Host ringing={false} />));
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-add-code")).not.toBeNull();
    expect(document.activeElement).toBe(before);
  });

  // Add a device is on the Profile page: the chat that rings is not on screen, and its Accept moves to the chat unless
  // the card was raised over a dialog (pages/Chat.tsx). Leaving Profile would close the dialog and end the pairing.
  for (const video of [false, true]) {
    it(`answered (${video ? "video" : "audio"}), stays on the page: the code and the enrollment keep running`, async () => {
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
      const accept = vi.fn();
      const view = renderApp(<OnProfile ringing={false} video={video} accept={accept} />, { route: "/profile" });
      view.engine.on("deviceEnrollInvite", () => waiting);
      view.engine.on("deviceHandoffVerifier", () => undefined);
      view.engine.on("deviceEnrollCancel", () => undefined);
      view.engine.on("deviceEnrollView", () => waiting);
      await view.user.type(screen.getByTestId("device-add-password"), "a long password");
      await view.user.click(screen.getByTestId("device-add-next"));
      await screen.findByTestId("device-add-code");

      await act(async () => view.rerender(<OnProfile ringing video={video} accept={accept} />));
      const card = await screen.findByRole("alertdialog");
      await view.user.click(within(card).getByRole("button", { name: video ? "Accept video call" : "Accept audio call" }));
      await act(async () => view.rerender(<OnProfile ringing={false} video={video} accept={accept} />));

      expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
      expect(screen.queryByTestId("device-add-code")).not.toBeNull();
      expect(screen.queryByTestId("chat-page")).toBeNull();
      expect(accept).toHaveBeenCalledWith(true);
    });
  }

  it("answered with no dialog under the card, says so: the chat opens as before", async () => {
    const accept = vi.fn();
    const view = renderApp(<IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={accept} onAcceptVideo={vi.fn()} onReject={vi.fn()} />);
    await view.user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Accept audio call" }));
    expect(accept).toHaveBeenCalledWith(false);
  });
});

/** Add a device on the Profile page, and a chat off screen that may ring, answered as pages/Chat.tsx answers it. */
function OnProfile({ ringing, video, accept }: { ringing: boolean; video: boolean; accept: (overDialog: boolean) => void }) {
  const [open, setOpen] = useState(true);
  const navigate = useNavigate();
  // `=== true`: a card that hands its Accept the click instead of the flag leaves the page.
  const answer = (overDialog: boolean) => { accept(overDialog); if (overDialog !== true) navigate("/chat/casper"); };
  return <>
    <Routes>
      <Route path="/profile" element={open ? <AddDeviceDialog onClose={() => setOpen(false)} /> : null} />
      <Route path="/chat/:id" element={<p data-testid="chat-page">Casper</p>} />
    </Routes>
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={video} onAcceptAudio={answer} onAcceptVideo={answer} onReject={vi.fn()} />}
  </>;
}

describe("a call that rings while this device joins a profile", () => {
  afterEach(() => { Reflect.deleteProperty(navigator, "userAgent"); });

  it("leaves the digits and the enrollment running", async () => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: PIXEL });
    const view = renderApp(<Joining ringing={false} />);
    view.engine.on("deviceEnrollReady", () => "ready");
    view.engine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    view.engine.on("deviceEnrollView", () => ({ role: "joiner", step: "confirm", digits: "482913" }));
    view.engine.on("deviceEnrollCancel", () => undefined);
    await view.user.click(await screen.findByTestId("device-join-next"));
    await screen.findByTestId("device-join-digits");

    await act(async () => view.rerender(<Joining ringing />));
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });

    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus());
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-join-digits")).not.toBeNull();
  });
});

const PIXEL = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const joinCode = createDeviceInvite(new Uint8Array(32).fill(7)).code;

/** The new device with Join profile open on a code, and a chat that may ring. */
function Joining({ ringing }: { ringing: boolean }) {
  const [open, setOpen] = useState(true);
  return <>
    {open && <JoinProfileDialog request={{ code: joinCode }} onClose={() => setOpen(false)} onRestore={() => {}} />}
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />}
  </>;
}
